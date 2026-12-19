import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import {
  getPurchaseOrdersGroupedApi,
  createPurchaseOrderBulkApi,
  addPurchaseOrderItemApi,
  updatePurchaseOrderApi,
  updatePurchaseOrderHeaderApi,
  deletePurchaseOrderApi,
  cancelPurchaseOrderApi,
  closePurchaseOrderApi,
  getPurchaseOrderClosePreviewApi,
  deleteCancelledPurchaseOrderApi,
} from "../../api/api";
import DataTable from "../../components/DataTable";
import EntitySelect from "../../components/EntitySelect";
import ModuleGuide from "../../components/ModuleGuide";
import { useEntityLookup } from "../../hooks/useEntityLookup";

// A Purchase Order can cover several materials from the same vendor — under
// the hood each material is still its own row sharing one po_no (so Gate →
// Weighbridge can track each material's delivery independently), but the
// UI here treats a po_no as ONE order: one row in the list, one edit panel
// that lets you keep adding materials to it, not several duplicate-looking
// rows for the same PO number.
const emptyHeader = { vendor_id: "", po_date: "", validity: "", do_no: "" };
const emptyItem = { material_id: "", variety_id: "", qty: "", rate: "" };

export default function PurchaseOrdersPage() {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const vendors = useEntityLookup("vendor");
  const materials = useEntityLookup("material");
  const varieties = useEntityLookup("variety");

  // "Cart" state for creating a brand-new multi-item PO.
  const [header, setHeader] = useState(emptyHeader);
  const [currentItem, setCurrentItem] = useState(emptyItem);
  const [cartItems, setCartItems] = useState([]);

  // Editing an EXISTING PO
  const [editingPoNo, setEditingPoNo] = useState(null);
  const [editHeader, setEditHeader] = useState(emptyHeader);
  const [editItems, setEditItems] = useState([]);
  const [newItem, setNewItem] = useState(emptyItem);

  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [closeDialog, setCloseDialog] = useState(null);
  const [closeBusy, setCloseBusy] = useState(false);

  const load = () => {
    setLoading(true);
    getPurchaseOrdersGroupedApi()
      .then((res) => setOrders(res.data.data ?? res.data))
      .catch(() => setError("Failed to load purchase orders"))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const handleHeaderChange = (e) => setHeader({ ...header, [e.target.name]: e.target.value });
  const handleItemChange = (e) => setCurrentItem({ ...currentItem, [e.target.name]: e.target.value });
  const setItemField = (name) => (id) => setCurrentItem({ ...currentItem, [name]: id });
  const setHeaderField = (name) => (id) => setHeader({ ...header, [name]: id });

  const handleAddItem = () => {
    setError("");
    if (!currentItem.material_id || !currentItem.qty || !currentItem.rate) {
      setError("Pick a material and enter qty and rate before adding it to the PO.");
      return;
    }
    const dupe = cartItems.some(
      (i) => i.material_id === currentItem.material_id && i.variety_id === currentItem.variety_id
    );
    if (dupe) {
      setError("That material/variety combo is already in this PO — remove it first if you want to change the qty/rate.");
      return;
    }
    setCartItems([...cartItems, { ...currentItem }]);
    setCurrentItem(emptyItem);
  };

  const handleRemoveItem = (index) => {
    setCartItems(cartItems.filter((_, i) => i !== index));
  };

  const handleSubmitCart = async (e) => {
    e.preventDefault();

    setError("");
    setInfo("");

    // 1. Validate PO header
    if (!header.vendor_id) {
      setError("Vendor is required.");
      return;
    }

    if (!header.po_date) {
      setError("PO Date is required.");
      return;
    }

    // 2. Validate cart
    if (!Array.isArray(cartItems) || cartItems.length === 0) {
      setError("Add at least one material to the PO before submitting.");
      return;
    }

    // 3. Validate each item
    const seen = new Set();

    for (let i = 0; i < cartItems.length; i++) {
      const item = cartItems[i];

      const materialId = Number(item.material_id);
      const varietyId = item.variety_id && item.variety_id !== "" ? Number(item.variety_id) : null;

      const key = `${materialId}-${varietyId ?? "null"}`;

      if (seen.has(key)) {
        setError(
          `Duplicate material/variety combination at item ${i + 1}. Please remove the duplicate item.`
        );
        return;
      }

      seen.add(key);

      if (!Number.isInteger(materialId) || materialId <= 0) {
        setError(`Item ${i + 1}: valid material is required.`);
        return;
      }

      if (varietyId !== null && (!Number.isInteger(varietyId) || varietyId <= 0)) {
        setError(`Item ${i + 1}: invalid variety.`);
        return;
      }

      if (item.qty === undefined || item.qty === null || item.qty === "") {
        setError(`Item ${i + 1}: quantity is required.`);
        return;
      }

      const qty = Number(item.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        setError(`Item ${i + 1}: quantity must be greater than 0.`);
        return;
      }

      if (item.rate === undefined || item.rate === null || item.rate === "") {
        setError(`Item ${i + 1}: rate is required.`);
        return;
      }

      const rate = Number(item.rate);
      if (!Number.isFinite(rate) || rate < 0) {
        setError(`Item ${i + 1}: rate must be a valid number.`);
        return;
      }
    }

    // 4. Build EXACT backend payload
    const payload = {
      vendor_id: Number(header.vendor_id),
      po_date: header.po_date,
      validity: header.validity || null,
      do_no: header.do_no?.trim() || null,
      uploaded_by_vendor: false,
      // plant_id will be taken from req.user.plant_id in backend
      items: cartItems.map((item) => ({
        material_id: Number(item.material_id),
        variety_id: item.variety_id && item.variety_id !== "" ? Number(item.variety_id) : null,
        qty: Number(item.qty),
        rate: Number(item.rate),
      })),
    };

    // 5. API request
    try {
      console.log("CREATE PO PAYLOAD:", payload);

      const res = await createPurchaseOrderBulkApi(payload);

      setInfo(
        res.data?.msg || "Purchase order created successfully."
      );

      // 6. Reset form
      setHeader(emptyHeader);
      setCurrentItem(emptyItem);
      setCartItems([]);

      // 7. Reload PO list
      load();
    } catch (err) {
      console.error("CREATE PO ERROR:", err);

      setError(
        err.response?.data?.msg ||
          err.response?.data?.message ||
          "Failed to create purchase order."
      );
    }
  };

  // ---- editing an existing PO (header + items) ----
  const handleEditPo = (po) => {
    setError("");
    setInfo("");
    setEditingPoNo(po.po_no);
    setEditHeader({
      vendor_id: po.vendor_id || "",
      po_date: po.po_date?.slice(0, 10) || "",
      validity: po.validity?.slice(0, 10) || "",
      do_no: po.do_no || "",
    });
    setEditItems(
      po.items.map((i) => ({
        id: i.id,
        material_id: i.material_id || "",
        variety_id: i.variety_id || "",
        qty: i.qty,
        rate: i.rate,
      }))
    );
    setNewItem(emptyItem);
  };

  const handleCancelEdit = () => {
    setEditingPoNo(null);
    setEditHeader(emptyHeader);
    setEditItems([]);
    setNewItem(emptyItem);
  };

  const handleEditHeaderChange = (e) => setEditHeader({ ...editHeader, [e.target.name]: e.target.value });
  const setEditHeaderField = (name) => (id) => setEditHeader({ ...editHeader, [name]: id });

  const handleSaveHeader = async () => {
    setError("");
    setInfo("");
    try {
      // Matching backend: /api/purchase/po/:po_no/header
      await updatePurchaseOrderHeaderApi(editingPoNo, {
        vendor_id: editHeader.vendor_id ? Number(editHeader.vendor_id) : undefined,
        po_date: editHeader.po_date || undefined,
        validity: editHeader.validity || undefined,
        do_no: editHeader.do_no || undefined,
      });
      setInfo(`PO ${editingPoNo} details updated.`);
      load();
    } catch (err) {
      setError(err.response?.data?.msg || err.response?.data?.message || "Could not update PO details");
    }
  };

  const handleEditItemFieldChange = (itemId, field, value) => {
    setEditItems((prev) => prev.map((it) => (it.id === itemId ? { ...it, [field]: value } : it)));
  };

  const handleSaveItem = async (item) => {
    setError("");
    setInfo("");
    try {
      // Matching backend: PUT /api/purchase/:id
      await updatePurchaseOrderApi(item.id, {
        material_id: Number(item.material_id),
        variety_id: item.variety_id ? Number(item.variety_id) : null,
        qty: Number(item.qty),
        rate: Number(item.rate),
      });
      setInfo("Material line updated.");
      load();
    } catch (err) {
      setError(err.response?.data?.msg || err.response?.data?.message || "Could not update that line item");
    }
  };

  const handleRemoveExistingItem = async (itemId) => {
    if (!window.confirm("Remove this material from the PO?")) return;
    setError("");
    setInfo("");
    try {
      // Matching backend: DELETE /api/purchase/:id
      await deletePurchaseOrderApi(itemId);
      setEditItems((prev) => prev.filter((it) => it.id !== itemId));
      setInfo("Material removed from the PO.");
      load();
    } catch {
      setError("Could not remove that line item");
    }
  };

  const handleNewItemChange = (e) => setNewItem({ ...newItem, [e.target.name]: e.target.value });
  const setNewItemField = (name) => (id) => setNewItem({ ...newItem, [name]: id });

  const handleAddItemToExistingPo = async () => {
    setError("");
    setInfo("");
    if (!newItem.material_id || !newItem.qty || !newItem.rate) {
      setError("Pick a material and enter qty and rate before adding it.");
      return;
    }
    try {
      // Matching backend: POST /api/purchase/po/:po_no/items
      const res = await addPurchaseOrderItemApi(editingPoNo, {
        material_id: Number(newItem.material_id),
        variety_id: newItem.variety_id ? Number(newItem.variety_id) : null,
        qty: Number(newItem.qty),
        rate: Number(newItem.rate),
      });
      const created = res.data.data;
      setEditItems((prev) => [
        ...prev,
        {
          id: created.id,
          material_id: created.material_id,
          variety_id: created.variety_id || "",
          qty: created.qty,
          rate: created.rate,
        },
      ]);
      setNewItem(emptyItem);
      setInfo(res.data.msg || "Material added to the PO.");
      load();
    } catch (err) {
      setError(err.response?.data?.msg || err.response?.data?.message || "Could not add that material");
    }
  };

  // Only offered once a PO is cancelled — removes it from the list permanently.
  const handleDeleteWholePo = async (po) => {
    if (!window.confirm(`Permanently delete the cancelled PO ${po.po_no} from the list?\n\nThis can't be undone.`)) return;
    setError("");
    setInfo("");
    try {
      await deleteCancelledPurchaseOrderApi(po.po_no);
      setInfo(`PO ${po.po_no} deleted.`);
      load();
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.msg || "Delete failed");
    }
  };

  // Cancel the whole PO at whatever stage it is.
  const handleCancelPo = async (po) => {
    if (
      !window.confirm(
        `Cancel the whole Purchase Order ${po.po_no}?\n\n` +
          `It will be cancelled at whatever stage it is, and nothing more can be received against it.\n` +
          `This can't be undone.`,
      )
    )
      return;
    setError("");
    setInfo("");
    try {
      const res = await cancelPurchaseOrderApi(po.po_no);
      setInfo(`${res.data?.msg || `PO ${po.po_no} cancelled`}.${res.data?.warning ? ` ${res.data.warning}` : ""}`);
      load();
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.msg || "Could not cancel the PO");
    }
  };

  const handleClosePo = async (po) => {
    setError(""); setInfo("");
    setCloseDialog({ po, preview: null });
    setCloseBusy(true);
    try {
      const res = await getPurchaseOrderClosePreviewApi(po.po_no);
      setCloseDialog({ po, preview: res.data.data });
    } catch (err) {
      setCloseDialog(null);
      setError(err.response?.data?.message || err.response?.data?.msg || "Unable to load current purchase quantities.");
    } finally { setCloseBusy(false); }
  };

  const confirmClosePo = async () => {
    if (!closeDialog?.preview || closeBusy) return;
    setCloseBusy(true);
    try {
      const res = await closePurchaseOrderApi(closeDialog.po.po_no);
      if (editingPoNo === closeDialog.po.po_no) handleCancelEdit();
      setInfo(res.data?.msg || "Purchase Order closed.");
      setCloseDialog(null);
      load();
    } catch (err) {
      setCloseDialog(null);
      setError(err.response?.data?.message || err.response?.data?.msg || "Could not close Purchase Order.");
      load();
    } finally { setCloseBusy(false); }
  };

  const handleDeleteWholePoById = (id) => {
    const po = orders.find((o) => String(o.id) === String(id));
    if (po) handleDeleteWholePo(po);
  };

  const materialLabel = (id) => materials.getLabel(id);
  const varietyLabel = (id) => (id ? varieties.getLabel(id) : "—");

  return (
    <div>
      {closeDialog && createPortal(
        <div style={{ position: "fixed", inset: 0, zIndex: 10000, background: "rgba(20,32,29,.48)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }} onKeyDown={(e) => { if (e.key === "Escape" && !closeBusy) setCloseDialog(null); }}>
          <section role="alertdialog" aria-modal="true" aria-labelledby="close-po-title" aria-describedby="close-po-description" style={{ background: "#fffdf7", color: "#14201d", border: "1px solid #e0d6bd", borderRadius: 18, padding: 24, width: "min(540px, 100%)", maxHeight: "85vh", overflowY: "auto", boxShadow: "0 20px 60px #0003" }}>
            <h2 id="close-po-title" style={{ margin: "0 0 16px", color: "#0f766e" }}>Close Purchase Order?</h2>
            <div id="close-po-description" style={{ lineHeight: 1.65 }}>
              <p>Are you sure you want to close <strong>{closeDialog.po.po_no}</strong>?</p>
              {closeDialog.preview ? <>
                <div>Ordered: <strong>{Number(closeDialog.preview.ordered_qty).toFixed(3)} Qtl</strong></div>
                <div>Received (finalized): <strong>{Number(closeDialog.preview.received_qty).toFixed(3)} Qtl</strong></div>
                <div>Remaining unfulfilled: <strong>{Number(closeDialog.preview.remaining_qty).toFixed(3)} Qtl</strong></div>
                {closeDialog.preview.active_trucks > 0 && <p style={{ color: "#92400e" }}>{closeDialog.preview.active_trucks} attached truck(s) are still being processed. They can complete their existing receipts.</p>}
                <p>Existing stock and receipts will be preserved. No new gate entries can be attached to this order. Trucks already attached may finish their existing receipts. This cannot be undone from the order page.</p>
              </> : <p>Checking current receipt quantities…</p>}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 24 }}>
              <button type="button" autoFocus className="dt-btn" disabled={closeBusy} onClick={() => setCloseDialog(null)}>Cancel</button>
              <button type="button" className="dt-btn" style={{ background: "#0f766e", color: "white", padding: "10px 18px" }} disabled={closeBusy || !closeDialog.preview} onClick={confirmClosePo}>{closeBusy ? "Please wait…" : "Confirm Close"}</button>
            </div>
          </section>
        </div>, document.body
      )}
      <h2 style={{ marginTop: 0 }}>Purchase Orders</h2>
      {error && <div className="dt-error">{error}</div>}
      {info && (
        <div className="dt-error" style={{ background: "#eaf7ea", color: "#2b7a2b" }}>
          {info}
        </div>
      )}

      {editingPoNo ? (
        <div className="module-guide" style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Editing PO {editingPoNo}</h3>

          <form className="sf-form" onSubmit={(e) => e.preventDefault()}>
            <EntitySelect
              entity="vendor"
              label="Vendor"
              value={editHeader.vendor_id}
              onChange={setEditHeaderField("vendor_id")}
              required
              creatable
              onCreated={vendors.refetch}
            />
            <div className="sf-field">
              <label>PO Date</label>
              <input name="po_date" type="date" value={editHeader.po_date} onChange={handleEditHeaderChange} required />
            </div>
            <div className="sf-field">
              <label>Validity (optional)</label>
              <input name="validity" type="date" value={editHeader.validity} onChange={handleEditHeaderChange} />
            </div>
            <div className="sf-field">
              <label>DO No. (optional)</label>
              <input name="do_no" value={editHeader.do_no} onChange={handleEditHeaderChange} />
            </div>
            <button type="button" className="sf-submit" onClick={handleSaveHeader}>
              Save PO Details
            </button>
          </form>

          <h4>Materials on this PO</h4>
          <div className="dt-wrapper">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>Material</th>
                  <th>Variety</th>
                  <th>Qty (Qtl)</th>
                  <th>Rate</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {editItems.map((item) => (
                  <tr key={item.id}>
                    <td style={{ minWidth: 160 }}>
                      <EntitySelect
                        entity="material"
                        value={item.material_id}
                        onChange={(id) => handleEditItemFieldChange(item.id, "material_id", id)}
                      />
                    </td>
                    <td style={{ minWidth: 140 }}>
                      <EntitySelect
                        entity="variety"
                        value={item.variety_id}
                        onChange={(id) => handleEditItemFieldChange(item.id, "variety_id", id)}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        value={item.qty}
                        style={{ width: 90 }}
                        onChange={(e) => handleEditItemFieldChange(item.id, "qty", e.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        step="0.01"
                        value={item.rate}
                        style={{ width: 90 }}
                        onChange={(e) => handleEditItemFieldChange(item.id, "rate", e.target.value)}
                      />
                    </td>
                    <td style={{ display: "flex", gap: 6 }}>
                      <button className="dt-btn" onClick={() => handleSaveItem(item)}>Save</button>
                      <button className="dt-btn" onClick={() => handleRemoveExistingItem(item.id)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h4>Add another material to this PO</h4>
          <form className="sf-form" onSubmit={(e) => e.preventDefault()}>
            <EntitySelect
              entity="material"
              label="Material"
              value={newItem.material_id}
              onChange={setNewItemField("material_id")}
              required
              creatable
              onCreated={materials.refetch}
            />
            <EntitySelect
              entity="variety"
              label="Variety (optional)"
              value={newItem.variety_id}
              onChange={setNewItemField("variety_id")}
              creatable
            />
            <div className="sf-field">
              <label>Qty (Qtl)</label>
              <input name="qty" type="number" value={newItem.qty} onChange={handleNewItemChange} />
            </div>
            <div className="sf-field">
              <label>Rate</label>
              <input name="rate" type="number" step="0.01" value={newItem.rate} onChange={handleNewItemChange} />
            </div>
            <button type="button" className="sf-submit" onClick={handleAddItemToExistingPo}>
              + Add Material to PO
            </button>
          </form>

          <button type="button" className="sf-cancel" onClick={handleCancelEdit}>
            Done Editing
          </button>
        </div>
      ) : (
        <>
          <form className="sf-form" onSubmit={(e) => e.preventDefault()}>
            <EntitySelect
              entity="vendor"
              label="Vendor"
              value={header.vendor_id}
              onChange={setHeaderField("vendor_id")}
              required
              creatable
              onCreated={vendors.refetch}
            />
            <div className="sf-field">
              <label>PO Date</label>
              <input name="po_date" type="date" value={header.po_date} onChange={handleHeaderChange} required />
            </div>
            <div className="sf-field">
              <label>Validity (optional)</label>
              <input name="validity" type="date" value={header.validity} onChange={handleHeaderChange} />
            </div>
            <div className="sf-field">
              <label>DO No. (optional)</label>
              <input name="do_no" value={header.do_no} onChange={handleHeaderChange} />
            </div>
          </form>

          <div className="module-guide" style={{ marginBottom: 16 }}>
            <h4>Add materials to this PO — one at a time, add as many as this vendor is supplying</h4>
            <form className="sf-form" onSubmit={(e) => e.preventDefault()}>
              <EntitySelect
                entity="material"
                label="Material"
                value={currentItem.material_id}
                onChange={setItemField("material_id")}
                required
                creatable
                onCreated={materials.refetch}
              />
              <EntitySelect
                entity="variety"
                label="Variety (optional)"
                value={currentItem.variety_id}
                onChange={setItemField("variety_id")}
                creatable
              />
              <div className="sf-field">
                <label>Qty (Qtl)</label>
                <input name="qty" type="number" value={currentItem.qty} onChange={handleItemChange} />
              </div>
              <div className="sf-field">
                <label>Rate</label>
                <input name="rate" type="number" step="0.01" value={currentItem.rate} onChange={handleItemChange} />
              </div>
              <button type="button" className="sf-submit" onClick={handleAddItem}>
                + Add Material to PO
              </button>
            </form>

            {cartItems.length > 0 && (
              <div className="dt-wrapper" style={{ marginTop: 12 }}>
                <table className="dt-table">
                  <thead>
                    <tr>
                      <th>Material</th>
                      <th>Variety</th>
                      <th>Qty (Qtl)</th>
                      <th>Rate</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {cartItems.map((item, i) => (
                      <tr key={i}>
                        <td>{materialLabel(item.material_id)}</td>
                        <td>{varietyLabel(item.variety_id)}</td>
                        <td>{item.qty}</td>
                        <td>{item.rate}</td>
                        <td>
                          <button className="dt-btn" onClick={() => handleRemoveItem(i)}>Remove</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <button
              className="sf-submit"
              style={{ marginTop: 12 }}
              onClick={handleSubmitCart}
              disabled={cartItems.length === 0}
            >
              Create Purchase Order ({cartItems.length} item{cartItems.length === 1 ? "" : "s"})
            </button>
          </div>
        </>
      )}

      <DataTable
        loading={loading}
        rows={orders}
        onEdit={handleEditPo}
        onDelete={handleDeleteWholePoById}
        // Live POs: Edit + Cancel. Once cancelled, the only action left is Delete.
        showEdit={(row) => !["cancelled", "closed"].includes(row.approval_status)}
        showDelete={(row) => row.approval_status === "cancelled"}
        extraActions={(row) =>
          ["cancelled", "closed"].includes(row.approval_status) ? null : (
            <>
              <button className="dt-btn dt-btn-danger" onClick={() => handleCancelPo(row)}>Cancel</button>
              {["approved", "pending_approval"].includes(row.approval_status) && <button className="dt-btn" disabled={closeBusy} onClick={() => handleClosePo(row)}>Close</button>}
            </>
          )
        }
        columns={[
          { key: "po_no", label: "PO No." },
          {
            key: "vendor",
            label: "Vendor",
            render: (row) => (row.vendor ? `${row.vendor.name} (${row.vendor.vendor_code})` : vendors.getLabel(row.vendor_id)),
          },
          {
            key: "materials",
            label: "Materials",
            render: (row) => (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {row.items.map((i) => (
                  <span key={i.id}>
                    {i.material?.name || materialLabel(i.material_id)}
                    {i.variety ? ` (${i.variety.variety_name})` : ""} — {i.qty} @ {i.rate}
                  </span>
                ))}
              </div>
            ),
          },
          {
            key: "total_qty",
            label: "Total Qty (Qtl)",
            render: (row) => row.total_qty ?? row.items.reduce((s, i) => s + Number(i.qty), 0),
          },
          { key: "po_date", label: "PO Date" },
          {
            key: "approval_status",
            label: "Status",
            render: (row) => (
              <span style={{
                padding: "4px 8px",
                borderRadius: "4px",
                fontSize: "12px",
                fontWeight: "bold",
                backgroundColor: row.approval_status === "approved" ? "#e3f1ee" :
                              (row.approval_status === "rejected" || row.approval_status === "cancelled") ? "#fbeae7" : row.approval_status === "closed" ? "#eee8d6" : "#fdf1d6",
                color: row.approval_status === "approved" ? "#0b5f58" :
                       (row.approval_status === "rejected" || row.approval_status === "cancelled") ? "#b3261e" : row.approval_status === "closed" ? "#5b6660" : "#8a5a00"
              }}>
                {row.approval_status?.replace("_", " ").toUpperCase() || "PENDING"}
              </span>
            )
          },
        ]}
      />

      <ModuleGuide
        title="multi-item Purchase Orders"
        steps={[
          "Pick the vendor and PO date once, then add as many materials/varieties as that vendor is supplying — each becomes its own line item under the same PO number.",
          "The PO number is generated automatically once you submit — you don't need to type one.",
          "The list below shows ONE row per PO, with all its materials listed together — not one confusing duplicate row per material.",
          "Edit opens that PO's full details: change vendor/date/DO No. once for the whole order, edit or remove any existing material line, and add more materials to it at any time — a PO stays editable until it's fully processed.",
          "Each line item still moves through Gate → Weighbridge independently, since each is its own material with its own quantity.",
          "Cancel (Actions column) cancels the whole PO at whatever stage it is. A PO can't be deleted while it is live — once it is Cancelled, Delete is the only action left, and it removes that PO from the list permanently.",
          "Close preserves receipts and stock and removes the PO from new gate attachments.",
          "There's no manual 'Convert' step — once a truck against a line item is gated in, sampled, lab-accepted, and weighed, the Purchase record is created automatically.",
        ]}
      />
    </div>
  );
}