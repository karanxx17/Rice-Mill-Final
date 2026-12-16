import "../gate/OperationalForms.css";
import { useState, useEffect } from "react";
import {
  getLotsApi,
  startUnloadingApi,
  completeUnloadingApi,
  getWeightSlipsApi,
  getGateEntryApi,
  getWarehouseSummaryApi,
  getInwardSlipPdfApi,
} from "../../api/api";
import DataTable from "../../components/DataTable";
import ModuleGuide from "../../components/ModuleGuide";
import EntitySelect from "../../components/EntitySelect";
import PdfPreviewModal from "../../components/PdfPreviewModal";
import { useEntityLookup } from "../../hooks/useEntityLookup";
import { KG_PER_QTL, QtlToKg } from "../../utils/units";

// Backend stock / lot quantities are already in Qtl — show them as they are.
const fmtQtl = (v) => Math.round((Number(v) || 0) * 100) / 100;

const startForm0 = {
  gate_entry_id: "",
  warehouse_id: "",
  bin_id: "",
};

export default function UnloadingPage() {
  const [inProgressLots, setInProgressLots] = useState([]);
  const [unloadedLots, setUnloadedLots] = useState([]);
  const [loading, setLoading] = useState(true);
  const [weighbridgeGateEntryIds, setWeighbridgeGateEntryIds] = useState(new Set());
  const [startFormState, setStartFormState] = useState(startForm0);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  
  const [unloadingItems, setUnloadingItems] = useState([]);
  const [isUnloadingFormOpen, setIsUnloadingFormOpen] = useState(false);
  const [currentGateEntryId, setCurrentGateEntryId] = useState(null);
  const [pdfPreview, setPdfPreview] = useState(null); // { url, fileName, title }
  const [slipLoadingId, setSlipLoadingId] = useState(null);
  const [currentWarehouseId, setCurrentWarehouseId] = useState(null);

  // Details for whichever warehouse is currently selected in the Start
  // Unloading form — capacity, current stock, and what's already sitting
  // in it, so you can see what you're unloading into before committing.
  const [warehouseSummary, setWarehouseSummary] = useState(null);
  const [loadingWarehouseSummary, setLoadingWarehouseSummary] = useState(false);

  const gateEntries = useEntityLookup("gate_entry");
  const materials = useEntityLookup("material");
  const warehouses = useEntityLookup("warehouse");
  const bins = useEntityLookup("bin");

  const load = () => {
    setLoading(true);
    Promise.all([getLotsApi(), getWeightSlipsApi()])
      .then((res) => {
        const lotsRes = res[0].data.data ?? res[0].data;
        const slipsRes = res[1].data.data ?? res[1].data;
        setInProgressLots((lotsRes || []).filter((lot) => lot.unloading_status === "in_progress"));
        setUnloadedLots(
          (lotsRes || []).filter((lot) => lot.unloading_status === "completed")
        );
        const ids = new Set((slipsRes || []).map((s) => Number(s.gate_entry_id)).filter(Boolean));
        setWeighbridgeGateEntryIds(ids);
      })
      .catch(() => setError("Failed to load unloading queue"))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  const handleStartSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setInfo("");
    try {
      const payload = {
        gate_entry_id: Number(startFormState.gate_entry_id),
        warehouse_id: Number(startFormState.warehouse_id),
      };
      if (startFormState.bin_id) payload.bin_id = Number(startFormState.bin_id);

      console.log('Starting unloading with payload:', payload);

      const res = await startUnloadingApi(payload);
      console.log('Start unloading response:', res.data);
      
      let lots = [];
      if (res.data.data && res.data.data.lots) {
        lots = res.data.data.lots;
      } else if (res.data.lots) {
        lots = res.data.lots;
      }
      
      if (!lots || lots.length === 0) {
        setError("No lots were created. Please check if the gate entry has materials.");
        return;
      }

      const materialsList = res.data.data?.materials || [];
      const unloadingItemsList = lots.map((lot, index) => {
        const material = materialsList[index] || { id: lot.material_id, name: `Material ${lot.material_id}` };
        return {
          lot_id: lot.id,
          lot_no: lot.lot_no,
          material_id: material.id || lot.material_id,
          material_name: material.name || 'Unknown Material',
          assigned_qty: Number(material.assigned_qty || 0),
          bag_size: "",
          accepted_bags: "",
          rejected_bags: "0",
          accepted_qty: 0,
          rejected_qty: 0,
        };
      });

      setUnloadingItems(unloadingItemsList);
      setCurrentGateEntryId(startFormState.gate_entry_id);
      setCurrentWarehouseId(startFormState.warehouse_id);
      setIsUnloadingFormOpen(true);
      
      setInfo(
        `Unloading started — ${lots.length} lot(s) opened. Enter bag counts for each material below.`
      );
      setStartFormState(startForm0);
      gateEntries.refetch();
      load();
    } catch (err) {
      console.error('Start unloading error:', err);
      console.error('Error response:', err.response);
      
      let errorMsg = "Could not start unloading — ";
      if (err.response?.data?.msg) {
        errorMsg += err.response.data.msg;
      } else if (err.response?.data?.message) {
        errorMsg += err.response.data.message;
      } else {
        errorMsg += "Please ensure the gate entry has been weighed and has materials assigned.";
      }
      setError(errorMsg);
    }
  };

  // Function to open bag count form for a single lot
  const openBagCountForm = (lot) => {
    setUnloadingItems([{
      lot_id: lot.id,
      lot_no: lot.lot_no,
      material_id: lot.material_id,
      material_name: lot.material?.name || 'Unknown Material',
      warehouse_id: currentWarehouseId || lot.warehouse_id,
      gate_entry_id: currentGateEntryId,
      bag_size: lot.bag_size || "",
      accepted_bags: lot.accepted_bags || "",
      rejected_bags: lot.rejected_bags || "0",
      accepted_qty: QtlToKg(lot.qty || 0), // Lot.qty is Qtl; this form field is kg
      rejected_qty: QtlToKg(lot.rejected_qty || 0),
    }]);
    setIsUnloadingFormOpen(true);
  };

  const handleUnloadingItemChange = (index, field, value) => {
    const updatedItems = [...unloadingItems];
    updatedItems[index][field] = value;
    
    if (field === 'bag_size' || field === 'accepted_bags' || field === 'rejected_bags') {
      const bagSize = Number(updatedItems[index].bag_size) || 0;
      const acceptedBags = Number(updatedItems[index].accepted_bags) || 0;
      const rejectedBags = Number(updatedItems[index].rejected_bags) || 0;
      updatedItems[index].accepted_qty = Math.round(bagSize * acceptedBags * 100) / 100;
      updatedItems[index].rejected_qty = Math.round(bagSize * rejectedBags * 100) / 100;
    }
    
    setUnloadingItems(updatedItems);
  };

  const handleCompleteUnloading = async () => {
    setError("");
    setInfo("");
    
    // Check if there are items to process
    if (!unloadingItems || unloadingItems.length === 0) {
      setError("No items to complete unloading. Please start unloading first.");
      return;
    }
    
    for (const item of unloadingItems) {
      if (!item.bag_size || Number(item.bag_size) <= 0) {
        setError(`Please enter bag size for ${item.material_name}`);
        return;
      }
      if (item.accepted_bags === "" || Number(item.accepted_bags) < 0) {
        setError(`Please enter accepted bags for ${item.material_name}`);
        return;
      }
      if (Number(item.accepted_bags) + Number(item.rejected_bags || 0) <= 0) {
        setError(`At least one bag (accepted or rejected) required for ${item.material_name}`);
        return;
      }
    }

    try {
      const payload = {
        items: unloadingItems.map(item => ({
          lot_id: item.lot_id || null,
          gate_entry_id: currentGateEntryId || item.gate_entry_id || null,
          warehouse_id: item.warehouse_id || currentWarehouseId || null,
          material_id: item.material_id || null,
          variety_id: item.variety_id || null,
          bag_size: Number(item.bag_size),
          accepted_bags: Number(item.accepted_bags),
          rejected_bags: Number(item.rejected_bags || 0)
        }))
      };

      console.log('Sending payload:', payload);

      // Call the API without the id parameter since route is now /complete-unloading
      const res = await completeUnloadingApi(payload);
      
      console.log('Complete unloading response:', res.data);
      setInfo(res.data.msg || "All materials unloaded successfully.");
      setIsUnloadingFormOpen(false);
      setUnloadingItems([]);
      setCurrentGateEntryId(null);
      setCurrentWarehouseId(null);
      gateEntries.refetch();
      load();
    } catch (err) {
      console.error('Complete unloading error:', err);
      console.error('Error response:', err.response);
      setError(err.response?.data?.msg || err.response?.data?.message || "Completing unloading failed");
    }
  };

  // Fetch capacity/stock details for whichever warehouse is currently
  // selected in the Start Unloading form.
  useEffect(() => {
    if (!startFormState.warehouse_id) {
      setWarehouseSummary(null);
      return;
    }
    let cancelled = false;
    setLoadingWarehouseSummary(true);
    getWarehouseSummaryApi(startFormState.warehouse_id)
      .then((res) => {
        if (!cancelled) setWarehouseSummary(res.data.data);
      })
      .catch(() => {
        if (!cancelled) setWarehouseSummary(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingWarehouseSummary(false);
      });
    return () => {
      cancelled = true;
    };
  }, [startFormState.warehouse_id]);

  const addCustomUnloadingItem = () => {
    const newItem = {
      lot_id: null,
      lot_no: "New material",
      material_id: "",
      variety_id: "",
      warehouse_id: currentWarehouseId,
      gate_entry_id: currentGateEntryId,
      material_name: "New Material",
      bag_size: "",
      accepted_bags: "",
      rejected_bags: "0",
      accepted_qty: 0,
      rejected_qty: 0,
    };
    setUnloadingItems((prev) => [...prev, newItem]);
  };

  const renderUnloadingForm = () => {
    if (!isUnloadingFormOpen) return null;

    return (
      <div style={{ 
        background: '#fffcf5', 
        padding: '20px', 
        borderRadius: '8px', 
        marginTop: '20px',
        border: '2px solid #0f766e'
      }}>
        <h3 style={{ marginTop: 0 }}>Complete Unloading - Enter Bag Counts for Each Material</h3>
        
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
          <button type="button" className="dt-btn" onClick={addCustomUnloadingItem}>
            + Add another material
          </button>
        </div>

        {unloadingItems.map((item, index) => (
          <div key={item.lot_id || `${item.material_id || 'new'}-${index}`} style={{ 
            border: '1px solid #e8e0cc', 
            padding: '15px', 
            borderRadius: '6px', 
            marginBottom: '15px',
            background: 'white'
          }}>
            <h4 style={{ margin: '0 0 10px 0', color: '#14201d' }}>
              {item.lot_id ? `${item.material_name} (Lot: ${item.lot_no})` : 'New material / variety found'}
            </h4>
            {Number(item.assigned_qty) > 0 && (
              <div className="field-hint" style={{ margin: "-6px 0 10px" }}>
                Assigned on this vehicle: <strong>{Number(item.assigned_qty).toFixed(3)} Qtl</strong>
              </div>
            )}
            {!item.lot_id && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginBottom: '12px' }}>
                <div className="sf-field" style={{ marginBottom: 0 }}>
                  <label>Material</label>
                  <EntitySelect
                    entity="material"
                    label="Material"
                    value={item.material_id}
                    onChange={(id) => {
                      const updated = [...unloadingItems];
                      updated[index].material_id = id;
                      updated[index].material_name = materials.getLabel(id) || 'New Material';
                      setUnloadingItems(updated);
                    }}
                  />
                </div>
              </div>
            )}
            
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
              <div className="sf-field" style={{ marginBottom: 0 }}>
                <label>Bag Size (kg)</label>
                <input
                  type="number"
                  step="0.01"
                  value={item.bag_size}
                  onChange={(e) => handleUnloadingItemChange(index, 'bag_size', e.target.value)}
                  required
                />
              </div>
              
              <div className="sf-field" style={{ marginBottom: 0 }}>
                <label>Accepted Bags</label>
                <input
                  type="number"
                  step="1"
                  min="0"
                  value={item.accepted_bags}
                  onChange={(e) => handleUnloadingItemChange(index, 'accepted_bags', e.target.value)}
                  required
                />
              </div>
              
              <div className="sf-field" style={{ marginBottom: 0 }}>
                <label>Rejected Bags</label>
                <input
                  type="number"
                  step="1"
                  min="0"
                  value={item.rejected_bags}
                  onChange={(e) => handleUnloadingItemChange(index, 'rejected_bags', e.target.value)}
                />
              </div>
            </div>

            <div style={{ 
              marginTop: '10px', 
              padding: '8px 12px', 
              background: '#f1ebda', 
              borderRadius: '4px',
              display: 'flex',
              gap: '20px',
              flexWrap: 'wrap'
            }}>
              <span>
                <strong>Accepted Qty:</strong> {item.accepted_qty || 0} kg 
                ({Math.round((item.accepted_qty || 0) / KG_PER_QTL * 100) / 100} Qtl)
              </span>
              <span>
                <strong>Rejected Qty:</strong> {item.rejected_qty || 0} kg
                ({Math.round((item.rejected_qty || 0) / KG_PER_QTL * 100) / 100} Qtl)
              </span>
              <span>
                <strong>Total:</strong> {Math.round(((item.accepted_qty || 0) + (item.rejected_qty || 0)) * 100) / 100} kg
              </span>
            </div>
          </div>
        ))}

        <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
          <button className="sf-submit" onClick={handleCompleteUnloading}>
            Complete All Unloading
          </button>
          <button 
            type="button" 
            className="sf-cancel" 
            onClick={() => {
              setIsUnloadingFormOpen(false);
              setUnloadingItems([]);
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    );
  };

  const handleViewInwardSlip = async (row) => {
    setError("");
    setSlipLoadingId(row.id);
    try {
      const res = await getInwardSlipPdfApi(row.id);
      const url = window.URL.createObjectURL(new Blob([res.data], { type: "application/pdf" }));
      setPdfPreview({ url, fileName: `inward-slip-${row.lot_no}.pdf`, title: `Inward Slip — ${row.lot_no}` });
    } catch (err) {
      setError(err.response?.data?.message || "Couldn't generate the Inward Slip PDF");
    } finally {
      setSlipLoadingId(null);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>Unloading</h2>
      {error && <div className="dt-error">{error}</div>}
      {info && (
        <div className="dt-error" style={{ background: "#e3f1ee", color: "#0b5f58" }}>
          {info}
        </div>
      )}

      {!isUnloadingFormOpen && (
        <>
          <h3 style={{ marginTop: 0 }}>Start Unloading</h3>
          <form className="sf-form rm-operational-form rm-unloading-form" onSubmit={handleStartSubmit}>
            <EntitySelect
              entity="gate_entry"
              label="Gate Entry"
              value={startFormState.gate_entry_id}
              onChange={(id) => setStartFormState({ ...startFormState, gate_entry_id: id })}
              filter={(row) =>
                row.gate_status === "in_process" && weighbridgeGateEntryIds.has(Number(row.id))
              }
              required
            />
            <EntitySelect
              entity="warehouse"
              label="Warehouse"
              value={startFormState.warehouse_id}
              onChange={(id) => setStartFormState({ ...startFormState, warehouse_id: id })}
              required
              creatable
            />

            {startFormState.warehouse_id && (
              <div className="rm-full-row"
                style={{
                  padding: "10px 12px",
                  background: "#fffcf5",
                  border: "1px solid #e8e0cc",
                  borderRadius: 6,
                  fontSize: 13,
                  marginTop: 0,
                  marginBottom: 0,
                }}
              >
                {loadingWarehouseSummary && <div style={{ color: "#5b6660" }}>Loading warehouse details…</div>}
                {!loadingWarehouseSummary && warehouseSummary && (
                  <>
                    <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: warehouseSummary.materials.length ? 8 : 0 }}>
                      <span>
                        <strong>Capacity:</strong>{" "}
                        {warehouseSummary.capacity != null ? `${fmtQtl(warehouseSummary.capacity)} Qtl` : "Not set"}
                      </span>
                      <span>
                        <strong>Current stock:</strong> {fmtQtl(warehouseSummary.total_stock)} Qtl
                      </span>
                      <span
                        style={{
                          color:
                            warehouseSummary.remaining_capacity != null && warehouseSummary.remaining_capacity <= 0
                              ? "#dc2626"
                              : "#0b5f58",
                          fontWeight: 600,
                        }}
                      >
                        Remaining:{" "}
                        {warehouseSummary.remaining_capacity != null
                          ? `${fmtQtl(warehouseSummary.remaining_capacity)} Qtl`
                          : "Unlimited"}
                      </span>
                    </div>
                    {warehouseSummary.materials.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        {warehouseSummary.materials.map((m) => (
                          <span key={m.material_id} style={{ color: "#4b5753" }}>
                            {m.material_name}: <strong>{fmtQtl(m.qty)} Qtl</strong>
                          </span>
                        ))}
                      </div>
                    )}
                    {warehouseSummary.materials.length === 0 && (
                      <span style={{ color: "#5b6660" }}>No stock currently in this warehouse.</span>
                    )}
                  </>
                )}
                {!loadingWarehouseSummary && !warehouseSummary && (
                  <span style={{ color: "#dc2626" }}>Could not load warehouse details.</span>
                )}
              </div>
            )}

            <div style={{ display: "flex", gap: 8 }}>
              <button className="sf-submit" type="submit">
                Start Unloading
              </button>
            </div>
          </form>
        </>
      )}

      {renderUnloadingForm()}

      <h3 style={{ marginTop: 24 }}>Awaiting Manual Check &amp; Bag Count</h3>
      <p className="field-hint" style={{ marginTop: -6 }}>
        Truck is open at the factory for a manual check. Once done, enter the bag size and
        accepted/rejected bag counts for each material to finish unloading.
      </p>
      <DataTable
        loading={loading}
        rows={inProgressLots}
        columns={[
          { key: "lot_no", label: "Lot No." },
          {
            key: "vendor_name",
            label: "Vendor Name",
            render: (row) => row.purchase?.gateEntry?.vendor?.name || "—",
          },
          {
            key: "po_no",
            label: "PO No.",
            render: (row) => row.purchase?.purchaseOrder?.po_no || "—",
          },
          {
            key: "vehicle_no",
            label: "Vehicle No.",
            render: (row) => row.purchase?.gateEntry?.vehicle?.vehicle_no || "—",
          },
          { key: "material", label: "Material", render: (row) => row.material?.name || "—" },
          {
            key: "gate_entry_id",
            label: "Gate Entry",
            render: (row) =>
              row.purchase?.gate_entry_id
                ? gateEntries.getLabel(row.purchase.gate_entry_id)
                : "—",
          },
          {
            key: "warehouse_id",
            label: "Warehouse",
            render: (row) =>
              row.targetWarehouse
                ? `${row.targetWarehouse.name} (${row.targetWarehouse.warehouse_code})`
                : "—",
          },
          {
            key: "lab_comment",
            label: "Lab Comment",
            render: (row) => row.purchase?.gateEntry?.samplings?.find((s) => s.labTest?.comment)?.labTest?.comment || "—",
          },
          {
            key: "bag_actions",
            label: "Bag Count",
            render: (row) => (
              <button 
                className="dt-btn" 
                onClick={() => openBagCountForm(row)}
                style={{ background: '#0f766e', color: 'white' }}
              >
                Enter Bag Count
              </button>
            ),
          },
        ]}
      />

      <h3 style={{ marginTop: 24 }}>Unloaded Stock</h3>
      <p className="field-hint" style={{ marginTop: -6 }}>
        Unloading completed — accepted bags are counted and saved straight into the warehouse.
      </p>
      <DataTable
        loading={loading}
        rows={unloadedLots}
        columns={[
          { key: "lot_no", label: "Lot No." },
          {
            key: "vendor_name",
            label: "Vendor Name",
            render: (row) => row.purchase?.gateEntry?.vendor?.name || "—",
          },
          {
            key: "po_no",
            label: "PO No.",
            render: (row) => row.purchase?.purchaseOrder?.po_no || "—",
          },
          {
            key: "vehicle_no",
            label: "Vehicle No.",
            render: (row) => row.purchase?.gateEntry?.vehicle?.vehicle_no || "—",
          },
          { key: "material", label: "Material", render: (row) => row.material?.name || "—" },
          {
            key: "warehouse_id",
            label: "Warehouse",
            render: (row) =>
              row.stacks?.[0]?.warehouse
                ? `${row.stacks[0].warehouse.name} (${row.stacks[0].warehouse.warehouse_code})`
                : "—",
          },
          { key: "accepted_bags", label: "Accepted Bags" },
          { key: "rejected_bags", label: "Rejected Bags" },
          { key: "qty", label: "Accepted Qty (Qtl)", render: (row) => fmtQtl(row.qty) },
          { key: "rejected_qty", label: "Rejected Qty (Qtl)", render: (row) => fmtQtl(row.rejected_qty) },
          {
            key: "status",
            label: "Status",
            render: (row) => {
              const warehouseName = row.stacks?.[0]?.warehouse?.name;
              return (
                <span
                  style={{
                    display: "inline-block",
                    padding: "2px 8px",
                    borderRadius: 10,
                    background: "#e3f1ee",
                    color: "#0b5f58",
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  ✅ Unloaded into {warehouseName || "warehouse"}
                </span>
              );
            },
          },
          {
            key: "inward_slip",
            label: "Inward Slip",
            render: (row) => (
              <button className="dt-btn" disabled={slipLoadingId === row.id} onClick={() => handleViewInwardSlip(row)}>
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
        title="Unloading"
        steps={[
          "Only gate entries at 'in_process' (already weighed) show up in Start Unloading.",
          "Picking a warehouse shows its capacity, current stock, and what's already stored there.",
          "When you start unloading, the system automatically detects all materials from the gate entry.",
          "For each material, you'll enter the bag size and count of accepted/rejected bags.",
          "Quantities are calculated automatically based on bag size × number of bags.",
          "Rejected bags are recorded but never enter stock.",
          "Once all materials are completed, the gate entry moves to 'unloaded' and the accepted stock is saved straight into the chosen warehouse — no separate routing step needed.",
        ]}
      />
    </div>
  );
}
