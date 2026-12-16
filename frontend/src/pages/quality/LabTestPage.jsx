import { useState, useEffect, useRef } from "react";
import {
  getLabTestsApi,
  createLabTestApi,
  updateLabTestApi,
  updateLabTestVerdictApi,
  deleteLabTestApi,
  getMasterSettingsApi,
  getLabTestPdfApi,
} from "../../api/api";
import DataTable from "../../components/DataTable";
import ModuleGuide from "../../components/ModuleGuide";
import EntitySelect from "../../components/EntitySelect";
import PdfPreviewModal from "../../components/PdfPreviewModal";
import { useEntityLookup } from "../../hooks/useEntityLookup";

// Same MariaDB/Sequelize JSON-column quirk fixed elsewhere in this codebase:
// LabTest.material_id is a JSON array column that comes back from
// /api/lab-tests as a raw JSON string instead of an already-parsed array —
// without this, every existing test row showed "—" for its material (the
// Array.isArray check silently failed) and Edit couldn't pre-fill its
// material selection.
const parseIdArray = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return value ? [value] : [];
};

// More quality parameters — all optional (only the verdict is mandatory).
const EXTRA_PARAM_FIELDS = [
  { name: "pin_broken_pct", label: "Pin Broken %" },
  { name: "avg_length_mm", label: "Avg Length (mm)" },
  { name: "ddc_pct", label: "DDC %" },
  { name: "kett", label: "Kett" },
  { name: "light_yellow_pct", label: "Light Yellow %" },
  { name: "immature_pct", label: "Immature %" },
  { name: "white_belly_pct", label: "White Belly %" },
  { name: "add_mixing_pct", label: "Add Mixing %" },
];

// custom_params is a JSON column — it can come back as a raw string.
const parseCustomParams = (value) => {
  let list = value;
  if (typeof value === "string" && value.trim()) {
    try {
      list = JSON.parse(value);
    } catch {
      list = [];
    }
  }
  return Array.isArray(list) ? list.map((p) => ({ name: p?.name ?? "", value: p?.value ?? "" })) : [];
};

const OPTIONAL_READINGS = ["Green %", "Chalky %", "Choba %", "CB - Combined Broken %"];
const readingKey = (name) => String(name || "").trim().toLowerCase();
const isOptionalReading = (name) => OPTIONAL_READINGS.some((label) => readingKey(label) === readingKey(name));
const emptyReadings = () => Object.fromEntries(OPTIONAL_READINGS.map((label) => [label, ""]));

const emptyForm = {
  optional_readings: emptyReadings(),
  sampling_id: "",
  material_ids: [],
  moisture_pct: "",
  broken_pct: "",
  fm_pct: "",
  pin_broken_pct: "",
  avg_length_mm: "",
  ddc_pct: "",
  kett: "",
  light_yellow_pct: "",
  immature_pct: "",
  white_belly_pct: "",
  add_mixing_pct: "",
  custom_params: [],
  color: "",
  smell: "",
  variety_detected: "",
  comment: "",
  verdict: "accepted",
  tested_at: "",
};

const VERDICT_FILTERS = [
  { key: "", label: "All" },
  { key: "accepted", label: "Accepted" },
  { key: "rejected", label: "Rejected" },
  { key: "negotiation", label: "Negotiation" },
];

// datetime-local inputs need "YYYY-MM-DDTHH:mm"; API wants full ISO.
const toIso = (local) => (local ? new Date(local).toISOString() : "");
// Show the stored time in the user's own clock. (iso.slice(0, 16) read the UTC
// digits as if they were local, so the time shifted on every Edit + Save.)
const toLocal = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
// "" / null -> null, but a real 0 stays 0 (0% broken is a valid reading).
const numOrNull = (v) => (v === "" || v === null || v === undefined ? null : Number(v));

export default function LabTestPage() {
  const [tests, setTests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [verdictFilter, setVerdictFilter] = useState("");
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState(null);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");
  const [availableMaterials, setAvailableMaterials] = useState([]);
  const [allMaterials, setAllMaterials] = useState({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pdfPreview, setPdfPreview] = useState(null); // { url, fileName, title }
  const [pdfLoadingId, setPdfLoadingId] = useState(null);
  const formRef = useRef(null);

  const samplings = useEntityLookup("sampling");

  // Fetch all materials from master-settings
  useEffect(() => {
    getMasterSettingsApi('material')
      .then((res) => {
        const materials = res.data.data ?? res.data;
        const materialsMap = {};
        materials.forEach(material => {
          materialsMap[material.id] = material.name;
        });
        setAllMaterials(materialsMap);
      })
      .catch((err) => {
        console.error('Failed to load materials:', err);
        setError("Failed to load material names");
      });
  }, []);

  // When sampling changes, fetch its materials — excluding any that
  // already have a lab test for this sampling (each material only ever
  // gets one test now, so once tested it drops off this list instead of
  // being re-selectable).
  useEffect(() => {
    // EDITING an existing test: its material is fixed and it is, by
    // definition, already "tested" — the logic below would drop it from the
    // list and then clear the selection, leaving Save with no material (that
    // is why Edit never worked). Just show the test's own material.
    if (editingId) {
      const own = parseIdArray(form.material_ids);
      setAvailableMaterials(own.map((id) => ({ id, name: allMaterials[id] || `Material ${id}` })));
      return;
    }

    if (form.sampling_id) {
      const selectedSampling = samplings.rows.find(
        (row) => String(row.id) === String(form.sampling_id)
      );
      
      if (selectedSampling) {
        // Get materials from the sampling
        const samplingMaterialIds = parseIdArray(selectedSampling.material_id);

        const alreadyTestedIds = new Set(
          tests
            .filter((t) => String(t.sampling_id) === String(form.sampling_id))
            .flatMap((t) => (Array.isArray(t.material_id) ? t.material_id : t.material_id ? [t.material_id] : []))
            .map(Number)
        );

        const materials = samplingMaterialIds
          .filter((id) => !alreadyTestedIds.has(Number(id)))
          .map(id => ({
            id: id,
            name: allMaterials[id] || `Material ${id}`
          }));
        
        setAvailableMaterials(materials);

        // Auto-select the first still-untested material by default —
        // only one can be selected now, not "all of them".
        setForm(prev => ({
          ...prev,
          material_ids: materials.length > 0 ? [materials[0].id] : []
        }));
      }
    } else {
      setAvailableMaterials([]);
      setForm(prev => ({
        ...prev,
        material_ids: []
      }));
    }
  }, [form.sampling_id, samplings.rows, allMaterials, tests, editingId]);

  const load = (verdict = verdictFilter) => {
    setLoading(true);
    getLabTestsApi(verdict ? { verdict } : {})
      .then((res) => setTests(res.data.data ?? res.data))
      .catch(() => setError("Failed to load lab tests"))
      .finally(() => setLoading(false));
  };

  useEffect(() => load(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleFilterChange = (verdict) => {
    setVerdictFilter(verdict);
    load(verdict);
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm({ ...form, [name]: value });
  };

  // Inline "Additional Parameters": the user adds any quality feature a particular material needs.
  const addCustomParam = () =>
    setForm((prev) => ({ ...prev, custom_params: [...prev.custom_params, { name: "", value: "" }] }));
  const updateCustomParam = (idx, field, value) =>
    setForm((prev) => ({
      ...prev,
      custom_params: prev.custom_params.map((p, i) => (i === idx ? { ...p, [field]: value } : p)),
    }));
  const removeCustomParam = (idx) =>
    setForm((prev) => ({ ...prev, custom_params: prev.custom_params.filter((_, i) => i !== idx) }));

  // Only one material can be selected per test now — picking a different
  // one replaces the selection instead of adding to it.
  const handleMaterialSelect = (materialId) => {
    setForm(prev => ({
      ...prev,
      material_ids: [materialId]
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setInfo("");
    setIsSubmitting(true);

    try {
      // Validate material selection
      if (!form.material_ids || form.material_ids.length === 0) {
        setError("Please select a material for testing");
        setIsSubmitting(false);
        return;
      }

      const payload = {
        sampling_id: Number(form.sampling_id),
        material_id: form.material_ids.map(Number), // single-element array — one material per test
        moisture_pct: numOrNull(form.moisture_pct),
        broken_pct: numOrNull(form.broken_pct),
        fm_pct: numOrNull(form.fm_pct),
        ...Object.fromEntries(EXTRA_PARAM_FIELDS.map((f) => [f.name, numOrNull(form[f.name])])),
        custom_params: [...form.custom_params, ...OPTIONAL_READINGS.filter((name) => String(form.optional_readings[name] ?? "").trim() !== "").map((name) => ({ name, value: form.optional_readings[name] }))]
          .map((p) => ({ name: String(p.name || "").trim(), value: String(p.value ?? "").trim() }))
          .filter((p) => p.name),
        color: form.color || null,
        smell: form.smell || null,
        variety_detected: form.variety_detected ? Number(form.variety_detected) : null,
        comment: form.comment || null,
        verdict: form.verdict,
        tested_at: form.tested_at ? toIso(form.tested_at) : null,
      };

      if (editingId) {
        await updateLabTestApi(editingId, payload);
        setInfo("Lab test updated successfully!");
      } else {
        await createLabTestApi(payload);
        const testedMaterialName = allMaterials[form.material_ids[0]] || `Material ${form.material_ids[0]}`;
        setInfo(`Test submitted — verdict "${form.verdict}" applied for ${testedMaterialName}.`);
      }

      setForm(emptyForm);
      setEditingId(null);
      setAvailableMaterials([]);
      load();
    } catch (err) {
      setError(err.response?.data?.message || "Save failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEdit = (row) => {
    setEditingId(row.id);
    const materialIds = parseIdArray(row.material_id);
      
    setForm({
      sampling_id: row.sampling_id || "",
      material_ids: materialIds,
      moisture_pct: row.moisture_pct ?? "",
      broken_pct: row.broken_pct ?? "",
      fm_pct: row.fm_pct ?? "",
      ...Object.fromEntries(EXTRA_PARAM_FIELDS.map((f) => [f.name, row[f.name] ?? ""])),
      optional_readings: Object.fromEntries(OPTIONAL_READINGS.map((name) => [name, parseCustomParams(row.custom_params).find((p) => readingKey(p.name) === readingKey(name))?.value ?? ""])),
      custom_params: parseCustomParams(row.custom_params).filter((p) => !isOptionalReading(p.name)),
      color: row.color || "",
      smell: row.smell || "",
      variety_detected: row.variety_detected || "",
      comment: row.comment || "",
      verdict: row.verdict || "accepted",
      tested_at: toLocal(row.tested_at),
    });
    setError("");
    setInfo("");
    // The form sits above a long table — bring it into view.
    setTimeout(() => formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
  };

  const handleViewPdf = async (row) => {
    setError("");
    setPdfLoadingId(row.id);
    try {
      const res = await getLabTestPdfApi(row.id);
      const url = window.URL.createObjectURL(new Blob([res.data], { type: "application/pdf" }));
      const code = row.sampling?.sample_code || `test-${row.id}`;
      setPdfPreview({ url, fileName: `lab-test-${code}.pdf`, title: `Lab Test Report — ${code}` });
    } catch (err) {
      setError("Couldn't generate the Lab Test PDF");
    } finally {
      setPdfLoadingId(null);
    }
  };

  const handleCancel = () => {
    setEditingId(null);
    setForm(emptyForm);
    setAvailableMaterials([]);
    setError("");
    setInfo("");
  };

  const handleDelete = async (id) => {
    if (!window.confirm("Delete this lab test?")) return;
    try {
      await deleteLabTestApi(id);
      setInfo("Lab test deleted successfully!");
      load();
    } catch {
      setError("Delete failed");
    }
  };

  const handleReviseVerdict = async (id, verdict) => {
    setError("");
    setInfo("");
    try {
      await updateLabTestVerdictApi(id, verdict);
      setInfo(`Verdict revised to "${verdict}".`);
      load();
    } catch (err) {
      setError(err.response?.data?.message || "Verdict update failed");
    }
  };

  const getMaterialNames = (row) => {
    const materialIds = parseIdArray(row.material_id);
    
    if (materialIds.length === 0) return '—';
    
    return materialIds.map(id => allMaterials[id] || `Material ${id}`).join(', ');
  };

  // Inline styles
  const styles = {
    container: {
      padding: '20px',
      maxWidth: '1200px',
      margin: '0 auto',
    },
    pageHeader: {
      marginBottom: '24px',
    },
    pageTitle: {
      fontSize: '24px',
      fontWeight: '600',
      color: '#14201d',
      margin: '0 0 4px 0',
    },
    pageSubtitle: {
      fontSize: '14px',
      color: '#5b6660',
      margin: 0,
    },
    alert: {
      padding: '12px 16px',
      borderRadius: '6px',
      marginBottom: '16px',
      display: 'flex',
      alignItems: 'center',
      gap: '10px',
      fontSize: '14px',
    },
    alertError: {
      background: '#fbeae7',
      color: '#b3261e',
      border: '1px solid #efc4be',
    },
    alertSuccess: {
      background: '#e3f1ee',
      color: '#0b5f58',
      border: '1px solid #c4e0da',
    },
    alertIcon: {
      fontWeight: 'bold',
      fontSize: '16px',
    },
    formCard: {
      background: 'white',
      borderRadius: '8px',
      boxShadow: '0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.08)',
      padding: '24px',
      marginBottom: '24px',
    },
    formCardHeader: {
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: '20px',
      paddingBottom: '16px',
      borderBottom: '1px solid #e8e0cc',
    },
    formCardHeaderH3: {
      fontSize: '18px',
      fontWeight: '600',
      color: '#14201d',
      margin: 0,
    },
    btnCancel: {
      padding: '6px 16px',
      background: 'transparent',
      color: '#5b6660',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '14px',
      cursor: 'pointer',
      transition: 'all 0.2s',
    },
    formGrid: {
      display: 'grid',
      gridTemplateColumns: '1fr 1fr',
      gap: '20px',
    },
    formGroup: {
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
    },
    formGroupFull: {
      gridColumn: '1 / -1',
      display: 'flex',
      flexDirection: 'column',
      gap: '6px',
    },
    formLabel: {
      fontSize: '14px',
      fontWeight: '500',
      color: '#2f3a36',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
    },
    required: {
      color: '#b3261e',
      fontWeight: '600',
    },
    materialCountBadge: {
      fontSize: '12px',
      fontWeight: '400',
      color: '#5b6660',
      background: '#f1ebda',
      padding: '2px 10px',
      borderRadius: '12px',
      marginLeft: '4px',
    },
    formInput: {
      padding: '8px 12px',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '14px',
      transition: 'border-color 0.2s',
      background: 'white',
      width: '100%',
      boxSizing: 'border-box',
    },
    formSelect: {
      padding: '8px 12px',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '14px',
      transition: 'border-color 0.2s',
      background: 'white',
      width: '100%',
      boxSizing: 'border-box',
    },
    formTextarea: {
      padding: '8px 12px',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '14px',
      transition: 'border-color 0.2s',
      background: 'white',
      width: '100%',
      boxSizing: 'border-box',
      fontFamily: 'inherit',
      resize: 'vertical',
    },
    materialListContainer: {
      border: '1px solid #e8e0cc',
      borderRadius: '6px',
      overflow: 'hidden',
    },
    materialListHeader: {
      padding: '10px 12px',
      background: '#fffcf5',
      borderBottom: '1px solid #e8e0cc',
    },
    materialListActions: {
      display: 'flex',
      alignItems: 'center',
      gap: '12px',
    },
    btnAction: {
      padding: '4px 12px',
      background: 'white',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '13px',
      cursor: 'pointer',
      transition: 'all 0.2s',
      color: '#2f3a36',
    },
    selectedCount: {
      fontSize: '13px',
      color: '#5b6660',
      marginLeft: 'auto',
      fontWeight: '500',
    },
    materialList: {
      maxHeight: '150px',
      overflowY: 'auto',
      padding: '4px 0',
    },
    materialItem: {
      display: 'flex',
      alignItems: 'center',
      padding: '8px 12px',
      cursor: 'pointer',
      transition: 'background 0.15s',
      borderBottom: '1px solid #f7f2e5',
    },
    materialItemSelected: {
      background: '#e3f1ee',
    },
    materialCheckbox: {
      marginRight: '10px',
      width: '16px',
      height: '16px',
      cursor: 'pointer',
      accentColor: '#0f766e',
    },
    materialName: {
      fontSize: '14px',
      color: '#14201d',
      flex: 1,
    },
    formHint: {
      fontSize: '13px',
      color: '#b3261e',
      marginTop: '4px',
    },
    emptyState: {
      padding: '24px',
      textAlign: 'center',
      background: '#fffcf5',
      borderRadius: '6px',
      color: '#5b6660',
    },
    emptyIcon: {
      fontSize: '32px',
      display: 'block',
      marginBottom: '8px',
    },
    formActions: {
      display: 'flex',
      gap: '12px',
      marginTop: '24px',
      paddingTop: '20px',
      borderTop: '1px solid #e8e0cc',
    },
    btnSubmit: {
      padding: '10px 24px',
      background: '#0f766e',
      color: 'white',
      border: 'none',
      borderRadius: '4px',
      fontSize: '14px',
      fontWeight: '500',
      cursor: 'pointer',
      transition: 'all 0.2s',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
    },
    btnSubmitDisabled: {
      background: '#9fd0c8',
      cursor: 'not-allowed',
    },
    btnCancelForm: {
      padding: '10px 24px',
      background: 'transparent',
      color: '#5b6660',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      fontSize: '14px',
      cursor: 'pointer',
      transition: 'all 0.2s',
    },
    spinner: {
      display: 'inline-block',
      width: '16px',
      height: '16px',
      border: '2px solid rgba(255,255,255,0.3)',
      borderTopColor: 'white',
      borderRadius: '50%',
      animation: 'spin 0.6s linear infinite',
    },
    filterSection: {
      display: 'flex',
      gap: '8px',
      marginBottom: '16px',
      flexWrap: 'wrap',
    },
    filterButton: {
      padding: '6px 16px',
      border: '1px solid #d9d0bb',
      borderRadius: '4px',
      background: 'white',
      cursor: 'pointer',
      fontSize: '14px',
      transition: 'all 0.2s',
      color: '#2f3a36',
    },
    filterButtonActive: {
      background: '#0f766e',
      color: 'white',
      borderColor: '#0f766e',
    },
    tableSection: {
      background: 'white',
      borderRadius: '8px',
      boxShadow: '0 1px 3px rgba(0,0,0,0.12), 0 1px 2px rgba(0,0,0,0.08)',
      padding: '24px',
      marginBottom: '24px',
    },
    tableHeader: {
      display: 'flex',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: '16px',
    },
    tableHeaderH3: {
      fontSize: '16px',
      fontWeight: '600',
      color: '#14201d',
      margin: 0,
    },
    recordCount: {
      fontSize: '13px',
      color: '#7b847f',
      background: '#f1ebda',
      padding: '4px 12px',
      borderRadius: '12px',
    },
    badge: {
      padding: '4px 12px',
      borderRadius: '12px',
      fontSize: '12px',
      fontWeight: '500',
      display: 'inline-block',
    },
    badgeAccepted: {
      background: '#e3f1ee',
      color: '#0b5f58',
    },
    badgeRejected: {
      background: '#fbeae7',
      color: '#b3261e',
    },
    badgeNegotiation: {
      background: '#fff3e0',
      color: '#e65100',
    },
  };

  return (
    <div style={styles.container}>
      <style>
        {`
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
          .btn-cancel:hover {
            background: #f7f2e5;
            border-color: #b9b19b;
          }
          .btn-action:hover {
            background: #f1ebda;
            border-color: #b9b19b;
          }
          .material-item:hover {
            background: #f1f8f6;
          }
          .btn-submit:hover:not(:disabled) {
            background: #0b5f58;
            box-shadow: 0 2px 4px rgba(25,118,210,0.3);
          }
          .btn-cancel-form:hover {
            background: #f7f2e5;
          }
          .filter-btn:hover:not(.active) {
            background: #f1ebda;
          }
          .form-input:focus, .form-select:focus, .form-textarea:focus {
            outline: none;
            border-color: #0f766e;
            box-shadow: 0 0 0 2px rgba(25,118,210,0.1);
          }
          @media (max-width: 768px) {
            .form-grid {
              grid-template-columns: 1fr !important;
            }
            .form-group-full {
              grid-column: 1 !important;
            }
            .form-card-header {
              flex-direction: column;
              gap: 12px;
              align-items: flex-start;
            }
            .material-list-actions {
              flex-wrap: wrap;
            }
            .selected-count {
              margin-left: 0;
              width: 100%;
            }
          }
        `}
      </style>

      <div style={styles.pageHeader}>
        <h2 style={styles.pageTitle}>Lab Test Management</h2>
        <p style={styles.pageSubtitle}>Record quality test results and verdicts for sampled materials</p>
      </div>

      {error && (
        <div style={{...styles.alert, ...styles.alertError}}>
          <span style={styles.alertIcon}>✕</span>
          {error}
        </div>
      )}
      {info && (
        <div style={{...styles.alert, ...styles.alertSuccess}}>
          <span style={styles.alertIcon}>✓</span>
          {info}
        </div>
      )}

      <div style={styles.formCard} ref={formRef}>
        <div style={styles.formCardHeader}>
          <h3 style={styles.formCardHeaderH3}>
            {editingId ? "Update Lab Test" : "Create New Lab Test"}
          </h3>
          {editingId && (
            <button 
              className="btn-cancel"
              style={styles.btnCancel}
              onClick={handleCancel}
            >
              Cancel Edit
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit}>
          <div className="form-grid" style={styles.formGrid}>
            <div style={styles.formGroup}>
              <EntitySelect
                entity="sampling"
                label="Sampling"
                value={form.sampling_id}
                // Once the PO / SO behind a sampling is completed it is no
                // longer offered here (the backend computes order_completed).
                filter={(row) => !row.order_completed}
                onChange={(id) => {
                  setForm({
                    ...emptyForm,
                    sampling_id: id,
                  });
                }}
                required
                disabled={!!editingId}
              />
            </div>

            {form.sampling_id && availableMaterials.length > 0 && (
              <div style={styles.formGroupFull}>
                <label style={styles.formLabel}>
                  Material to Test
                  <span style={styles.required}>*</span>
                  <span style={styles.materialCountBadge}>
                    {availableMaterials.length} remaining
                  </span>
                </label>

                <div style={styles.materialListContainer}>
                  <div style={styles.materialList}>
                    {availableMaterials.map((material) => (
                      <label 
                        key={material.id} 
                        className="material-item"
                        style={{
                          ...styles.materialItem,
                          ...((form.material_ids || []).includes(material.id) ? styles.materialItemSelected : {})
                        }}
                      >
                        <input
                          type="radio"
                          name="material_to_test"
                          checked={(form.material_ids || []).includes(material.id)}
                          onChange={() => handleMaterialSelect(material.id)}
                          style={styles.materialCheckbox}
                          disabled={!!editingId}
                        />
                        <span style={styles.materialName}>{material.name}</span>
                      </label>
                    ))}
                  </div>
                </div>

                {(form.material_ids || []).length === 0 && (
                  <div style={styles.formHint}>
                    Please select a material for testing
                  </div>
                )}
              </div>
            )}

            {form.sampling_id && availableMaterials.length === 0 && (
              <div style={styles.formGroupFull}>
                <div style={styles.emptyState}>
                  <span style={styles.emptyIcon}>🔬</span>
                  <p>Every material on this sampling already has a lab test</p>
                </div>
              </div>
            )}

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Moisture %</label>
              <input
                name="moisture_pct"
                type="number"
                step="0.1"
                className="form-input"
                style={styles.formInput}
                value={form.moisture_pct}
                onChange={handleChange}
              />
            </div>

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Broken %</label>
              <input
                name="broken_pct"
                type="number"
                step="0.1"
                className="form-input"
                style={styles.formInput}
                value={form.broken_pct}
                onChange={handleChange}
              />
            </div>

            {OPTIONAL_READINGS.map((name) => (
              <div style={styles.formGroup} key={name}>
                <label style={styles.formLabel}>{name} (optional)</label>
                <input type="number" step="any" className="form-input" style={styles.formInput}
                  value={form.optional_readings[name] ?? ""}
                  onChange={(e) => setForm((prev) => ({ ...prev, optional_readings: { ...prev.optional_readings, [name]: e.target.value } }))} />
              </div>
            ))}
            {EXTRA_PARAM_FIELDS.map((f) => (
              <div style={styles.formGroup} key={f.name}>
                <label style={styles.formLabel}>{f.label}</label>
                <input
                  name={f.name}
                  type="number"
                  step="any"
                  className="form-input"
                  style={styles.formInput}
                  value={form[f.name]}
                  onChange={handleChange}
                />
              </div>
            ))}

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Foreign Matter %</label>
              <input
                name="fm_pct"
                type="number"
                step="0.1"
                className="form-input"
                style={styles.formInput}
                value={form.fm_pct}
                onChange={handleChange}
              />
            </div>

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Color</label>
              <input
                name="color"
                type="text"
                className="form-input"
                style={styles.formInput}
                value={form.color}
                onChange={handleChange}
              />
            </div>

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Smell</label>
              <input
                name="smell"
                type="text"
                className="form-input"
                style={styles.formInput}
                value={form.smell}
                onChange={handleChange}
              />
            </div>

            <div style={styles.formGroup}>
              <EntitySelect
                entity="variety"
                label="Variety Detected"
                value={form.variety_detected}
                onChange={(id) => setForm({ ...form, variety_detected: id })}
                creatable
              />
            </div>

            <div style={styles.formGroupFull}>
              <label style={styles.formLabel}>
                Additional Parameters
                <span style={{ fontWeight: 400, color: "#5b6660", fontSize: "12px" }}>
                  (optional — add any quality feature this material needs)
                </span>
              </label>
              {form.custom_params.map((cp, idx) => (
                <div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: "10px", marginBottom: "8px" }}>
                  <input
                    className="form-input"
                    style={styles.formInput}
                    placeholder="Parameter name (e.g. Husk %)"
                    value={cp.name}
                    maxLength={60}
                    onChange={(e) => updateCustomParam(idx, "name", e.target.value)}
                  />
                  <input
                    className="form-input"
                    style={styles.formInput}
                    placeholder="Value"
                    value={cp.value}
                    maxLength={60}
                    onChange={(e) => updateCustomParam(idx, "value", e.target.value)}
                  />
                  <button type="button" className="btn-action" style={styles.btnAction} onClick={() => removeCustomParam(idx)}>
                    Remove
                  </button>
                </div>
              ))}
              <div>
                <button type="button" className="btn-action" style={styles.btnAction} onClick={addCustomParam}>
                  + Add Parameter
                </button>
              </div>
            </div>

            <div style={styles.formGroupFull}>
              <label style={styles.formLabel}>Comment</label>
              <textarea
                name="comment"
                className="form-textarea"
                style={styles.formTextarea}
                value={form.comment}
                onChange={handleChange}
                rows={2}
              />
            </div>

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>
                Verdict
                <span style={styles.required}>*</span>
              </label>
              <select
                name="verdict"
                className="form-select"
                style={styles.formSelect}
                value={form.verdict}
                onChange={handleChange}
                required
              >
                <option value="accepted">Accepted</option>
                <option value="rejected">Rejected</option>
                <option value="negotiation">Negotiation</option>
              </select>
            </div>

            <div style={styles.formGroup}>
              <label style={styles.formLabel}>Tested At</label>
              <input
                name="tested_at"
                type="datetime-local"
                className="form-input"
                style={styles.formInput}
                value={form.tested_at}
                onChange={handleChange}
              />
            </div>
          </div>

          <div style={styles.formActions}>
            <button 
              className="btn-submit"
              style={{
                ...styles.btnSubmit,
                ...((isSubmitting || (!editingId && (!form.material_ids || form.material_ids.length === 0))) ? styles.btnSubmitDisabled : {})
              }}
              type="submit"
              disabled={isSubmitting || (!editingId && (!form.material_ids || form.material_ids.length === 0))}
            >
              {isSubmitting ? (
                <>
                  <span style={styles.spinner}></span>
                  {editingId ? "Updating..." : "Creating..."}
                </>
              ) : (
                editingId ? "Update Test" : "Submit Test"
              )}
            </button>
            {editingId && (
              <button 
                type="button" 
                className="btn-cancel-form"
                style={styles.btnCancelForm}
                onClick={handleCancel}
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>

      <div style={styles.tableSection}>
        <div style={styles.tableHeader}>
          <h3 style={styles.tableHeaderH3}>Lab Test Records</h3>
          <span style={styles.recordCount}>{tests.length} records</span>
        </div>

        <div style={styles.filterSection}>
          {VERDICT_FILTERS.map((f) => (
            <button
              key={f.key}
              className="filter-btn"
              style={{
                ...styles.filterButton,
                ...(verdictFilter === f.key ? styles.filterButtonActive : {})
              }}
              onClick={() => handleFilterChange(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>

        <DataTable
          loading={loading}
          rows={tests}
          onEdit={handleEdit}
          onDelete={handleDelete}
          columns={[
            {
              key: "sampling_id",
              label: "Sampling",
              render: (row) => samplings.getLabel(row.sampling_id),
            },
            {
              key: "vendor_name",
              label: "Vendor Name",
              render: (row) => {
                const sample = samplings.rows.find((s) => String(s.id) === String(row.sampling_id));
                return sample?._vendorName || row.sampling?.gateEntry?.vendor?.name || "—";
              },
            },
            {
              key: "po_no",
              label: "PO No.",
              render: (row) => {
                const sample = samplings.rows.find((s) => String(s.id) === String(row.sampling_id));
                return sample?._poNos?.length ? sample._poNos.join(", ") : "—";
              },
            },
            {
              key: "vehicle_no",
              label: "Vehicle No.",
              render: (row) => {
                const sample = samplings.rows.find((s) => String(s.id) === String(row.sampling_id));
                return sample?._vehicleNo || row.sampling?.gateEntry?.vehicle?.vehicle_no || "—";
              },
            },
            {
              key: "materials",
              label: "Materials",
              render: (row) => getMaterialNames(row),
            },
            { key: "moisture_pct", label: "Moisture %" },
            { key: "broken_pct", label: "Broken %" },
            { key: "fm_pct", label: "FM %" },
            {
              key: "verdict",
              label: "Verdict",
              render: (row) => {
                const badgeStyle = {
                  ...styles.badge,
                  ...(row.verdict === 'accepted' ? styles.badgeAccepted : 
                     row.verdict === 'rejected' ? styles.badgeRejected : 
                     styles.badgeNegotiation)
                };
                return <span style={badgeStyle}>{row.verdict}</span>;
              },
            },
            {
              key: "report",
              label: "Report",
              render: (row) => (
                <button className="dt-btn" disabled={pdfLoadingId === row.id} onClick={() => handleViewPdf(row)}>
                  {pdfLoadingId === row.id ? "Generating…" : "PDF"}
                </button>
              ),
            },
            {
              key: "revise",
              label: "Revise Verdict",
              render: (row) => (
                <select
                  style={styles.formSelect}
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) {
                      handleReviseVerdict(row.id, e.target.value);
                      e.target.value = "";
                    }
                  }}
                >
                  <option value="" disabled>Change to…</option>
                  <option value="accepted">Accepted</option>
                  <option value="rejected">Rejected</option>
                  <option value="negotiation">Negotiation</option>
                </select>
              ),
            },
          ]}
        />
      </div>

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
        title="Lab Tests"
        steps={[
          "Select a sampling that has materials ready for testing (samplings whose PO / SO is already completed are not listed).",
          "Choose which materials from the sampling you want to test.",
          "Enter the quality test results (moisture, broken, pin broken, avg length, DDC, kett, light yellow, immature, white belly, add mixing, FM %, color, smell). Every parameter is optional - only the verdict is required.",
          "Need a parameter that isn't listed for this material? Use + Add Parameter to add it inline (name + value).",
          "Select a verdict: Accepted, Rejected, or Negotiation.",
          "Accepted moves the gate entry forward. Rejected stops the load. Negotiation sends it to Sales for rate discussion.",
          "You can revise a verdict later using the dropdown in the table, or use Edit to correct the readings.",
          "Use the PDF button on any record to view / download its Lab Test Report. Once a sample is tested, the Composite Report tab can generate its composite report."
        ]}
      />
    </div>
  );
}