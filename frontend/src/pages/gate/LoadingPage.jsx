import "./OperationalForms.css";
import { useState, useEffect } from "react";
import {
  getLoadingsApi,
  createLoadingApi,
  updateLoadingApi,
  deleteLoadingApi,
  updateSalesOrderApi,
  getGateEntryByIdApi,
  getSalesOrderByIdApi,
  getOutwardSlipPdfApi,
  getLoadingStockApi,
} from "../../api/api";
import DataTable from "../../components/DataTable";
import EntitySelect from "../../components/EntitySelect";
import ModuleGuide from "../../components/ModuleGuide";
import PdfPreviewModal from "../../components/PdfPreviewModal";
import { useEntityLookup } from "../../hooks/useEntityLookup";
import { KG_PER_QTL } from "../../utils/units";

const emptyForm = { gate_entry_id: "", loaded_qty: "", remarks: "" };

export default function LoadingPage() {
  const [loadings, setLoadings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [pdfPreview, setPdfPreview] = useState(null); // { url, fileName, title }
  const [slipLoadingId, setSlipLoadingId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [selectedItems, setSelectedItems] = useState([]);
  const [materialQuantities, setMaterialQuantities] = useState({});
  // Same "bag size (kg) x no. of bags" entry Unloading uses — qty is
  // derived from these two, not typed directly, so a load always lines up
  // with a real, physical bag count.
  const [materialBagSizes, setMaterialBagSizes] = useState({});
  const [materialBagCounts, setMaterialBagCounts] = useState({});
  // The warehouse each selected material is loaded FROM (same idea as the
  // warehouse chosen in Unloading) — the loaded quantity is taken out of it.
  const [materialWarehouses, setMaterialWarehouses] = useState({});
  // material_id -> [{ warehouse_id, warehouse_name, available_qtl, packs:[{bag_size,bags,qty_qtl}] }]
  const [stockByMaterial, setStockByMaterial] = useState({});
  const [stockLoaded, setStockLoaded] = useState(false);
  const [stockTick, setStockTick] = useState(0); // bump to re-read stock after a save / delete
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [lastResult, setLastResult] = useState(null);
  const [completingSoId, setCompletingSoId] = useState(null);
  const [gateEntryMaterials, setGateEntryMaterials] = useState([]);
  const [loadingMaterials, setLoadingMaterials] = useState(false);
  // When editing an existing loading, this holds its ORIGINAL per-material
  // breakdown (material_id -> qty) so remaining capacity can be computed
  // correctly — this load's own prior contribution should count back
  // towards what's available to re-assign, not be treated as already gone.
  const [editingOwnQuantities, setEditingOwnQuantities] = useState({});
  // The Sales Order id this specific loading record belongs to (from
  // row.so_id) — used so editing can pull materials straight from the SO
  // itself instead of depending on the Gate Entry's own junction rows,
  // which aren't always populated for older/manually-created entries.
  const [editingSoId, setEditingSoId] = useState(null);

  const gateEntries = useEntityLookup("gate_entry");
  const vehicles = useEntityLookup("vehicle");
  const drivers = useEntityLookup("driver");
  const salesOrders = useEntityLookup("sales_order");
  const materials = useEntityLookup("material");
  const warehouses = useEntityLookup("warehouse");

  const getGateEntryRow = (gate_entry_id) =>
    gateEntries.rows.find((r) => String(r.id) === String(gate_entry_id));

  const selectedGateEntry = getGateEntryRow(form.gate_entry_id);

  // Fetch gate entry details with sales orders when selected
  useEffect(() => {
    const fetchGateEntryDetails = async () => {
      if (!form.gate_entry_id) {
        setGateEntryMaterials([]);
        return;
      }

      setLoadingMaterials(true);
      try {
        let materialsWithDetails = [];

        if (editingId && editingSoId) {
          // EDIT MODE: source materials straight from the Sales Order
          // itself, not the gate entry's junction rows — the loading
          // record's own so_id + material_quantities are all we need,
          // and this works even for gate entries whose junction data
          // wasn't populated (older entries, manual test data, etc).
          const soRes = await getSalesOrderByIdApi(editingSoId);
          const so = soRes.data.data || soRes.data;
          const items = Array.isArray(so.items) ? so.items : [];

          materialsWithDetails = items.map((item) => {
            const orderedQty = Number(item.qty || 0);
            const dispatchedQty = Number(item.dispatched_qty || 0);
            const ownQtyForThisMaterial = Number(
              editingOwnQuantities[item.material_id] || 0
            );
            const remainingQty = orderedQty - dispatchedQty + ownQtyForThisMaterial;
            const uniqueKey = `${so.id}-${item.material_id}`;

            return {
              id: uniqueKey,
              so_id: so.id,
              material_id: item.material_id,
              material_name:
                item.material?.name ||
                materials.rows.find((m) => String(m.id) === String(item.material_id))?.name ||
                `Material ${item.material_id}`,
              so_no: so.so_no,
              ordered_qty: orderedQty,
              dispatched_qty: dispatchedQty,
              remaining_qty: Math.max(remainingQty, 0),
              is_fully_loaded: remainingQty <= 0,
              so_status: so.so_status || "pending",
            };
          });
        } else {
          // CREATE MODE: source materials from the gate entry's own
          // sales_orders junction, same as before.
          const response = await getGateEntryByIdApi(form.gate_entry_id);
          const gateEntry = response.data.data || response.data;

          if (gateEntry && gateEntry.sales_orders && gateEntry.sales_orders.length > 0) {
            materialsWithDetails = gateEntry.sales_orders.map((so) => {
              const material = materials.rows.find((m) => String(m.id) === String(so.material_id));

              const orderedQty = Number(so.ordered_qty || so.qty || 0);
              const dispatchedQty = Number(so.dispatched_qty || 0);
              const remainingQty = orderedQty - dispatchedQty;

              const uniqueKey = `${so.so_id}-${so.material_id}`;

              return {
                id: uniqueKey,
                so_id: so.so_id,
                material_id: so.material_id,
                material_name: material?.name || `Material ${so.material_id}`,
                so_no: so.sales_order?.so_no || `SO-${so.so_id}`,
                ordered_qty: orderedQty,
                dispatched_qty: dispatchedQty,
                remaining_qty: Math.max(remainingQty, 0),
                is_fully_loaded: remainingQty <= 0,
                so_status: so.sales_order?.so_status || "pending",
              };
            });
          }
        }

        setGateEntryMaterials(materialsWithDetails);
      } catch (err) {
        console.error("Failed to fetch gate entry details:", err);
        setGateEntryMaterials([]);
      } finally {
        setLoadingMaterials(false);
      }
    };

    fetchGateEntryDetails();
  }, [form.gate_entry_id, salesOrders.rows, materials.rows, editingId, editingSoId, editingOwnQuantities]);

  const availableMaterials = gateEntryMaterials;

  // Live stock per warehouse for the materials on this truck.
  const stockMaterialKey = [...new Set(availableMaterials.map((m) => m.material_id))].join(",");
  useEffect(() => {
    if (!stockMaterialKey) {
      setStockByMaterial({});
      setStockLoaded(false);
      return undefined;
    }
    let alive = true;
    getLoadingStockApi(stockMaterialKey, editingId || undefined)
      .then((res) => {
        if (!alive) return;
        setStockByMaterial(res.data.data || {});
        setStockLoaded(true);
      })
      .catch(() => {
        if (!alive) return;
        setStockByMaterial({});
        setStockLoaded(false); // fall back to the plain warehouse list; the server still checks stock
      });
    return () => {
      alive = false;
    };
  }, [stockMaterialKey, editingId, stockTick]);

  // Warehouses to offer for a material: those holding stock of it (with the
  // quantity), or — if the stock figures couldn't be read — every warehouse.
  const warehouseOptionsFor = (material) => {
    if (stockLoaded) return stockByMaterial[material.material_id] || [];
    return warehouses.rows.map((w) => ({ warehouse_id: w.id, warehouse_name: w.name, available_qtl: null, packs: [] }));
  };
  // The chosen warehouse, or the only one with stock.
  const chosenWarehouse = (material) => {
    const picked = materialWarehouses[material.id];
    if (picked !== undefined && picked !== "") return String(picked);
    const options = warehouseOptionsFor(material);
    return options.length === 1 ? String(options[0].warehouse_id) : "";
  };
  const packLine = (p) => `${p.bag_size != null ? `${p.bag_size} kg` : "bulk"} x ${p.bags ?? "—"} bags (${p.qty_qtl} Qtl)`;

  const isAnyMaterialAvailable = availableMaterials.some(m => {
    const available =
      m.remaining_qty > 0 &&
      (editingId || !['dispatched', 'closed', 'cancelled'].includes(m.so_status));
    return available;
  });
  
  // Calculate total remaining quantity
  const totalRemainingQty = availableMaterials.reduce((sum, m) => {
    if (selectedItems.includes(m.id) && m.remaining_qty > 0) {
      return sum + m.remaining_qty;
    }
    return sum;
  }, 0);
  
  // Calculate total loaded quantity from material quantities
  const totalLoadedQty = Object.values(materialQuantities).reduce((sum, val) => {
    return sum + (Number(val) || 0);
  }, 0);

  const load = () => {
    setLoading(true);
    getLoadingsApi()
      .then((res) => setLoadings(res.data.data ?? res.data))
      .catch(() => setError("Failed to load loading records"))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm({ ...form, [name]: value });
  };

  const handleGateEntryChange = (gate_entry_id) => {
    setForm({ ...form, gate_entry_id });
    setSelectedItems([]);
    setMaterialQuantities({});
    setMaterialBagSizes({});
    setMaterialBagCounts({});
    setMaterialWarehouses({});
    setGateEntryMaterials([]);
  };

  const toggleItemSelection = (materialId) => {
    const deselect = selectedItems.includes(materialId);
    setSelectedItems(prev => deselect ? prev.filter(id => id !== materialId) : [...prev, materialId]);
    if (deselect) {
      for (const setter of [setMaterialQuantities, setMaterialBagSizes, setMaterialBagCounts, setMaterialWarehouses]) {
        setter(prev => {
          const next = { ...prev };
          delete next[materialId];
          return next;
        });
      }
    }
  };

  // Bag Size (kg) x Bags -> qty (Qtl) — same convention Unloading uses,
  // so a load always corresponds to a real, physical bag count rather
  // than an arbitrary typed number.
  // Bag Size is the only field in kg — its resulting quantity (like
  // everywhere else on this page: ordered/dispatched/remaining/loaded)
  // is in Qtl. 1 Qtl = 100 kg (utils/units.js), rounded to 3 decimals so small
  // bag counts still add up exactly (matches loading.controller.js's
  // bagsToQtl on the backend).
  const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

  const handleBagInputChange = (materialId, field, value) => {
    const material = availableMaterials.find(m => m.id === materialId);
    if (!material) return;

    const nextBagSize = field === "bagSize" ? Number(value) || 0 : Number(materialBagSizes[materialId] || 0);
    const nextBags = field === "bags" ? Number(value) || 0 : Number(materialBagCounts[materialId] || 0);
    const computedQty = round3((nextBagSize * nextBags) / KG_PER_QTL);

    if (computedQty > material.remaining_qty) {
      setError(`${nextBags} bags x ${nextBagSize} kg = ${computedQty} Qtl exceeds remaining quantity of ${material.remaining_qty} Qtl for ${material.material_name}`);
      return;
    }

    if (field === "bagSize") setMaterialBagSizes(prev => ({ ...prev, [materialId]: value }));
    else setMaterialBagCounts(prev => ({ ...prev, [materialId]: value }));

    setMaterialQuantities(prev => ({ ...prev, [materialId]: computedQty }));
    setError("");
  };

  // Shared by both create and edit: turn the current selectedItems +
  // materialQuantities state into a validated material_quantities[]
  // payload, and return it together with the computed total.
  const buildMaterialQuantitiesPayload = () => {
    if (selectedItems.length === 0) {
      throw new Error("Please select at least one material to load");
    }

    const quantities = [];
    let totalQty = 0;

    for (const materialId of selectedItems) {
      const qty = Number(materialQuantities[materialId] || 0);
      const bagSize = Number(materialBagSizes[materialId] || 0);
      const bags = Number(materialBagCounts[materialId] || 0);
      const material = availableMaterials.find((m) => m.id === materialId);

      if (bagSize <= 0 || bags <= 0) {
        throw new Error(`Please enter bag size and no. of bags for ${material?.material_name || "material"}`);
      }
      if (qty <= 0) {
        throw new Error(`Please enter quantity for ${material?.material_name || "material"}`);
      }
      if (!material) {
        throw new Error(`Material not found`);
      }
      if (qty > material.remaining_qty) {
        throw new Error(`Quantity for ${material.material_name} exceeds remaining (${material.remaining_qty})`);
      }

      // Warehouse to load from — and, when the stock figures are available, a
      // check against what that warehouse really holds (the server checks too).
      const warehouseId = chosenWarehouse(material);
      if (!warehouseId) {
        throw new Error(`Please select the warehouse to load ${material.material_name} from`);
      }
      if (stockLoaded) {
        const option = warehouseOptionsFor(material).find((o) => String(o.warehouse_id) === warehouseId);
        const pack = option?.packs.find((p) => p.bag_size == null || Math.abs(Number(p.bag_size) - bagSize) < 0.0005);
        if (!option || !pack) {
          throw new Error(
            `No ${bagSize} kg stock of ${material.material_name} in ${option?.warehouse_name || "that warehouse"}` +
              (option?.packs.length ? ` — it holds ${option.packs.map(packLine).join(", ")}` : "")
          );
        }
        if (qty > pack.qty_qtl + 0.0005) {
          throw new Error(`Only ${pack.qty_qtl} Qtl (${pack.bags} bags) of ${material.material_name} ${bagSize} kg is in ${option.warehouse_name}; this load needs ${qty} Qtl`);
        }
      }

      quantities.push({
        so_id: Number(material.so_id),
        material_id: Number(material.material_id),
        bag_size: bagSize,
        bags,
        qty,
        warehouse_id: Number(warehouseId),
      });
      totalQty += qty;
    }

    if (totalQty === 0) {
      throw new Error("Total loaded quantity must be greater than 0");
    }

    return { quantities, totalQty };
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setInfo("");
    setLastResult(null);
    
    try {
      if (editingId) {
        const { quantities, totalQty } = buildMaterialQuantitiesPayload();

        await updateLoadingApi(editingId, {
          loaded_qty: totalQty,
          remarks: form.remarks,
          material_quantities: quantities,
        });
        setInfo("Loading record updated — material breakdown saved.");
        gateEntries.refetch();
        salesOrders.refetch();
        materials.refetch();
      } else {
        const { quantities, totalQty } = buildMaterialQuantitiesPayload();

        const payload = {
          gate_entry_id: Number(form.gate_entry_id),
          loaded_qty: totalQty,
          material_quantities: quantities
        };
        
        if (form.remarks) payload.remarks = form.remarks;
        
        const res = await createLoadingApi(payload);
        setInfo(
          res.data.msg ||
            "Loading recorded — gate entry moved to 'loaded', ready for check-out."
        );
        setLastResult({
          results: res.data.results || [],
          all_fully_loaded: res.data.all_fully_loaded
        });
        gateEntries.refetch();
        salesOrders.refetch();
        materials.refetch();
      }
      setForm(emptyForm);
      setSelectedItems([]);
      setMaterialQuantities({});
      setMaterialBagSizes({});
      setMaterialBagCounts({});
      setMaterialWarehouses({});
      setEditingOwnQuantities({});
      setEditingId(null);
      setEditingSoId(null);
      setStockTick((n) => n + 1);
      load();
    } catch (err) {
      setError(
        err.response?.data?.msg ||
          err.response?.data?.message ||
          err.message ||
          "Save failed — please check your inputs."
      );
    }
  };

  const handleMarkCompleted = async () => {
    if (!lastResult) return;
    setCompletingSoId(true);
    setError("");
    try {
      // Mark all orders as completed
      for (const result of lastResult.results) {
        if (!result.is_fully_loaded) {
          await updateSalesOrderApi(result.so_id, { so_status: "closed" });
        }
      }
      setInfo(`Sales Order(s) marked completed with remaining quantities.`);
      setLastResult(null);
      salesOrders.refetch();
    } catch (err) {
      setError(err.response?.data?.msg || err.response?.data?.message || "Could not mark the order completed");
    } finally {
      setCompletingSoId(null);
    }
  };

  const handleEdit = (row) => {
    setEditingId(row.id);
    setEditingSoId(row.so_id || null);
    setForm({
      gate_entry_id: row.gate_entry_id || "",
      loaded_qty: row.loaded_qty ?? "",
      remarks: row.remarks || "",
    });

    const existingBreakdown = Array.isArray(row.items)
      ? row.items
      : [];

    if (existingBreakdown.length > 0) {
      const keys = [];
      const quantities = {};
      const bagSizes = {};
      const bagCounts = {};
      const warehouseByKey = {};
      const ownByMaterial = {};

      existingBreakdown.forEach((m) => {
        const uniqueKey = `${m.so_id}-${m.material_id}`;
        keys.push(uniqueKey);
        quantities[uniqueKey] = Number(m.qty) || 0;
        bagSizes[uniqueKey] = m.bag_size ?? "";
        bagCounts[uniqueKey] = m.bags ?? "";
        warehouseByKey[uniqueKey] = m.warehouse_id ?? ""; // loadings made before warehouses were recorded must be given one
        ownByMaterial[m.material_id] = Number(m.qty) || 0;
      });

      setSelectedItems(keys);
      setMaterialQuantities(quantities);
      setMaterialBagSizes(bagSizes);
      setMaterialBagCounts(bagCounts);
      setMaterialWarehouses(warehouseByKey);
      setEditingOwnQuantities(ownByMaterial);
    } else {
      setSelectedItems([]);
      setMaterialQuantities({});
      setMaterialBagSizes({});
      setMaterialBagCounts({});
      setMaterialWarehouses({});
      setEditingOwnQuantities({});
    }
  };

  const handleCancel = () => {
    setEditingId(null);
    setEditingSoId(null);
    setForm(emptyForm);
    setSelectedItems([]);
    setMaterialQuantities({});
    setMaterialBagSizes({});
    setMaterialBagCounts({});
    setMaterialWarehouses({});
    setEditingOwnQuantities({});
  };

  const handleDelete = async (id) => {
    if (!window.confirm("Delete this loading record?")) return;
    try {
      await deleteLoadingApi(id);
      setStockTick((n) => n + 1); // the stock went back into its warehouse
      gateEntries.refetch();
      salesOrders.refetch();
      load();
    } catch (err) {
      setError(err.response?.data?.msg || err.response?.data?.message || "Delete failed");
    }
  };

  const handleViewOutwardSlip = async (row) => {
    setError("");
    setSlipLoadingId(row.id);
    try {
      const res = await getOutwardSlipPdfApi(row.id);
      const url = window.URL.createObjectURL(new Blob([res.data], { type: "application/pdf" }));
      setPdfPreview({ url, fileName: `outward-slip-${row.loading_no}.pdf`, title: `Outward Slip — ${row.loading_no}` });
    } catch (err) {
      setError(err.response?.data?.message || "Couldn't generate the Outward Slip PDF");
    } finally {
      setSlipLoadingId(null);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>Loading</h2>
      <h3>{editingId ? "Edit Loading" : "Record Loading"}</h3>
      {error && <div className="dt-error">{error}</div>}
      {info && <div className="dt-success">{info}</div>}

      <form className="sf-form rm-operational-form rm-loading-form" onSubmit={handleSubmit}>
        <EntitySelect
          entity="gate_entry"
          label="Gate Entry"
          value={form.gate_entry_id}
          onChange={handleGateEntryChange}
          filter={(row) => row.entry_type === "sales" && row.gate_status === "waiting_loading"}
          required={!editingId}
          disabled={!!editingId}
        />
        
        {selectedGateEntry && (
          <>
            <div className="sf-field">
              <label>Details</label>
              <div
                style={{
                  padding: "8px 10px",
                  background: "#fffcf5",
                  border: "1px solid #e8e0cc",
                  borderRadius: 6,
                  fontSize: 13,
                }}
              >
                <div><strong>Vehicle:</strong> {vehicles.getLabel(selectedGateEntry.vehicle_id)}</div>
                <div><strong>Driver:</strong> {drivers.getLabel(selectedGateEntry.driver_id)}</div>
                <div><strong>Token:</strong> {selectedGateEntry.token_no}</div>
              </div>
            </div>
            
            <div className="sf-field rm-full-row rm-loading-materials">
              <div className="rm-loading-materials-head">
                <h3>{editingId ? "Edit Materials in This Load" : "Materials to Load"}</h3>
                {selectedItems.length > 0 && <button type="button" className="dt-btn" onClick={() => {
                  setSelectedItems([]); setMaterialQuantities({}); setMaterialBagSizes({});
                  setMaterialBagCounts({}); setMaterialWarehouses({});
                }}>Clear All</button>}
              </div>
              {loadingMaterials ? <p className="field-hint">Loading materials…</p> : !availableMaterials.length ? (
                <p className="field-hint">No materials found for this gate entry.</p>
              ) : <>
                <div className="sf-field">
                  <label htmlFor="loading-add-material">Add Material</label>
                  <select id="loading-add-material" value="" disabled={!isAnyMaterialAvailable || !availableMaterials.some(m => !selectedItems.includes(m.id) && m.remaining_qty > 0 && (editingId || !["dispatched", "closed", "cancelled"].includes(m.so_status)))} onChange={e => {
                    if (e.target.value) toggleItemSelection(e.target.value);
                  }}>
                    <option value="">Select material to load…</option>
                    {availableMaterials.filter(m => !selectedItems.includes(m.id)).map(m => {
                      const selectable = m.remaining_qty > 0 && (editingId || !["dispatched", "closed", "cancelled"].includes(m.so_status));
                      return <option key={m.id} value={m.id} disabled={!selectable}>{m.material_name} — {m.so_no} — {m.remaining_qty} Qtl remaining{!selectable ? " (Unavailable)" : ""}</option>;
                    })}
                  </select>
                  {!isAnyMaterialAvailable ? <p className="field-hint">No materials have remaining quantity or an open order.</p> :
                    !selectedItems.length && <p className="field-hint">Choose the material, then enter its warehouse, bag size and number of bags.</p>}
                </div>
                {availableMaterials.filter(m => selectedItems.includes(m.id)).map(material => {
                  const isSelectable = material.remaining_qty > 0 && (editingId || !["dispatched", "closed", "cancelled"].includes(material.so_status));
                  const qty = materialQuantities[material.id] || 0;
                  const options = warehouseOptionsFor(material);
                  const chosen = chosenWarehouse(material);
                  const option = options.find(o => String(o.warehouse_id) === chosen);
                  const typedSize = Number(materialBagSizes[material.id] || 0);
                  const pack = option?.packs.find(p => p.bag_size == null || Math.abs(Number(p.bag_size) - typedSize) < 0.0005);
                  return <section className="rm-loading-material-card" key={material.id}>
                    <div className="rm-loading-material-head">
                      <div>
                        <strong>{material.material_name}</strong>
                        <span className="field-hint"> · {material.so_no}</span>
                        <div className="field-hint">Ordered: {material.ordered_qty} Qtl · Dispatched: {material.dispatched_qty} Qtl · Remaining: <strong>{material.remaining_qty} Qtl</strong></div>
                      </div>
                      <button type="button" className="dt-btn dt-btn-danger" onClick={() => toggleItemSelection(material.id)}>Remove</button>
                    </div>
                    {!isSelectable ? <p className="field-hint" style={{color: "#b3261e"}}>This material is no longer available to load. Remove it to continue.</p> : <>
                      <div className="rm-loading-material-grid">
                        <div className="sf-field">
                          <label htmlFor={`load-wh-${material.id}`}>Warehouse</label>
                          <select id={`load-wh-${material.id}`} value={chosen} onChange={e => setMaterialWarehouses(prev => ({ ...prev, [material.id]: e.target.value }))} required>
                            <option value="">Select warehouse…</option>
                            {options.map(o => <option key={o.warehouse_id} value={o.warehouse_id}>{o.warehouse_name}{o.available_qtl != null ? ` — ${o.available_qtl} Qtl` : ""}</option>)}
                          </select>
                        </div>
                        <div className="sf-field">
                          <label htmlFor={`load-size-${material.id}`}>Bag Size (kg)</label>
                          <input id={`load-size-${material.id}`} type="number" min="0" step="0.01" required placeholder="e.g. 50" value={materialBagSizes[material.id] ?? ""} onChange={e => handleBagInputChange(material.id, "bagSize", e.target.value)} />
                        </div>
                        <div className="sf-field">
                          <label htmlFor={`load-bags-${material.id}`}>No. of Bags</label>
                          <input id={`load-bags-${material.id}`} type="number" min="0" step="1" required placeholder="Enter bags" value={materialBagCounts[material.id] ?? ""} onChange={e => handleBagInputChange(material.id, "bags", e.target.value)} />
                        </div>
                        <div className="sf-field">
                          <label>Loaded Qty (Qtl)</label>
                          <div className="rm-loading-qty">{qty}</div>
                        </div>
                      </div>
                      {stockLoaded && !options.length && <div className="rm-loading-stock" style={{ color: "#b3261e" }}>No stock of {material.material_name} is recorded in any warehouse.</div>}
                      {stockLoaded && option && <div className="rm-loading-stock" style={{ color: pack || !typedSize ? undefined : "#b3261e" }}>
                        <strong>Current stock:</strong> {option.packs.map(packLine).join(" · ")}
                        {option.reserved_qtl > 0 && ` · ${option.reserved_qtl} Qtl reserved for pending production`}
                        {typedSize > 0 && !pack && ` — no ${typedSize} kg stock here`}
                      </div>}
                      {qty > 0 && <p className="field-hint">{round3(material.remaining_qty - qty)} Qtl remaining after this truck</p>}
                    </>}
                  </section>;
                })}
              </>}
            </div>
          </>
        )}
        
        <div className="sf-field">
          <label>Total Loaded Qty (Qtl)</label>
          <input
            name="loaded_qty"
            type="number"
            step="0.001"
            value={totalLoadedQty || form.loaded_qty}
            readOnly
            required
            placeholder="Computed from bag size x bags above"
          />
          {selectedItems.length > 0 && (
            <p className="field-hint">
              Total remaining across selected materials: {totalRemainingQty} Qtl
            </p>
          )}
        </div>
        
        <div className="sf-field">
          <label>Remarks (optional)</label>
          <input name="remarks" value={form.remarks} onChange={handleChange} />
        </div>
        
        <div style={{ display: "flex", gap: 8 }}>
          <button 
            className="sf-submit" 
            type="submit"
            disabled={selectedItems.length === 0}
          >
            {editingId ? "Update Loading" : "Record Loading"}
          </button>
          {editingId && (
            <button type="button" className="sf-cancel" onClick={handleCancel}>
              Cancel
            </button>
          )}
        </div>
      </form>

      {lastResult && !lastResult.all_fully_loaded && (
        <div
          className="sf-form"
          style={{ background: "#fffbeb", border: "1px solid #f5d76e", marginTop: 0 }}
        >
          <h4 style={{ marginTop: 0 }}>Partial Loading Detected</h4>
          {lastResult.results.map((result, idx) => (
            <div key={idx} style={{ fontSize: 14, marginBottom: 4 }}>
              {result.so_no}: {result.dispatched_qty}/{result.ordered_qty} Qtl loaded — 
              <strong> {result.remaining_qty} Qtl remaining</strong>
              {result.is_fully_loaded && " ✅"}
            </div>
          ))}
          <p className="field-hint">
            Some materials still have remaining quantities. You can:
            <br />1. Generate another gate entry against the same Sales Order to load the rest
            <br />2. Or close the order now if no more will be loaded
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="sf-cancel"
              onClick={handleMarkCompleted}
              disabled={completingSoId}
            >
              {completingSoId ? "Marking Completed…" : "Close Order"}
            </button>
          </div>
        </div>
      )}
      
      {lastResult && lastResult.all_fully_loaded && (
        <div className="dt-success" style={{ marginTop: 0 }}>
          ✅ All materials are fully loaded!
          {lastResult.results.map((result, idx) => (
            <div key={idx}>
              {result.so_no}: {result.dispatched_qty}/{result.ordered_qty} loaded ✓
            </div>
          ))}
        </div>
      )}

      <DataTable
        loading={loading}
        rows={loadings}
        onEdit={handleEdit}
        onDelete={handleDelete}
        columns={[
          { key: "loading_no", label: "Loading No." },
          {
            key: "gate_entry_id",
            label: "Gate Entry",
            render: (row) => gateEntries.getLabel(row.gate_entry_id),
          },
          {
            key: "vehicle",
            label: "Vehicle No.",
            render: (row) => {
              const ge = getGateEntryRow(row.gate_entry_id);
              return ge ? vehicles.getLabel(ge.vehicle_id) : "—";
            },
          },
          {
            key: "so_id",
            label: "Sales Order",
            render: (row) => salesOrders.getLabel(row.so_id),
          },
          {
            key: "items",
            label: "Materials Loaded",
            render: (row) => {
              const breakdown = Array.isArray(row.items)
                ? row.items
                : [];
              if (breakdown.length === 0) {
                return row.remarks || "—";
              }
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {breakdown.map((m, idx) => {
                    const name =
                      materials.rows.find((mat) => String(mat.id) === String(m.material_id))?.name ||
                      `Material ${m.material_id}`;
                    return (
                      <span key={idx} style={{ fontSize: 12, whiteSpace: "nowrap" }}>
                        <strong>{name}:</strong>{" "}
                        {m.bag_size && m.bags ? `${m.bags} bags x ${m.bag_size} kg = ` : ""}
                        {m.qty} Qtl
                      </span>
                    );
                  })}
                </div>
              );
            },
          },
          {
            key: "warehouse",
            label: "Warehouse",
            render: (row) => {
              const ids = [...new Set((Array.isArray(row.items) ? row.items : []).map((m) => m.warehouse_id).filter(Boolean))];
              if (ids.length === 0) return <span style={{ color: "#8a928e" }}>Not recorded</span>;
              return ids.map((id) => warehouses.getLabel(id)).join(", ");
            },
          },
          { key: "loaded_qty", label: "Loaded Qty (Qtl)" },
          {
            key: "loaded_at",
            label: "Loaded At",
            render: (row) => (row.loaded_at ? new Date(row.loaded_at).toLocaleString() : "—"),
          },
          {
            key: "outward_slip",
            label: "Outward Slip",
            render: (row) => (
              <button className="dt-btn" disabled={slipLoadingId === row.id} onClick={() => handleViewOutwardSlip(row)}>
                {slipLoadingId === row.id ? "Generating…" : "View"}
              </button>
            ),
          },
        ]}
      />

      {pdfPreview && (
        <PdfPreviewModal
          title={pdfPreview.title}
          blobUrl={pdfPreview.url}
          fileName={pdfPreview.fileName}
          onClose={() => {
            window.URL.revokeObjectURL(pdfPreview.url);
            setPdfPreview(null);
          }}
        />
      )}

      <ModuleGuide
        title="Loading"
        steps={[
          "Only sales (outbound) gate entries that are checked in and 'waiting_loading' show up here — that happens right after the first weighment.",
          "Select the gate entry, then add the materials this truck is carrying from the dropdown.",
          "For each selected material choose the warehouse it is loaded from — the list shows what each warehouse holds. The loaded quantity is taken out of that warehouse's stock (oldest stock first), so Inventory, Warehouse / Stock and the reports always match what was loaded.",
          "Enter Bag Size (kg) and No. of Bags for each selected material, same as Unloading — the quantity is computed automatically. The bag size must be one the warehouse actually holds.",
          "Editing or deleting a loading puts its stock back into the warehouse. Loadings made before warehouses were recorded show 'Not recorded' — edit one to assign its warehouse.",
          "Each vehicle is loaded up to the quantity assigned to that vehicle, then proceeds to its second weighment—even if the overall Sales Order is only partially complete.",
          "After second weighment, the vehicle can be parked and checked out. Any remaining Sales Order quantity stays open for another vehicle.",
          "The Sales Order's dispatched quantity is cumulative across vehicles and is adjusted from the actual weighbridge net weight (within the allowed ±50 Qtl tolerance).",
          "You can also manually close the order if you want to stop loading the remaining quantity."
        ]}
      />
    </div>
  );
}
