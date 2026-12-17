import { useState } from "react";
import axiosInstance from "../../api/axiosInstance";

export default function ClearAllData() {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reset = async () => {
    if (busy || confirmation !== "CLEAR ALL DATA") return;
    setBusy(true); setError("");
    try {
      await axiosInstance.post("/admin-reset", { confirmation });
      window.alert("Database business records cleared. User accounts and roles retained.");
      window.location.reload();
    } catch (err) {
      setError(err.response?.data?.message || "Reset could not be confirmed. Check server status before retrying.");
    } finally { setBusy(false); }
  };
  return <div style={{marginBottom:16}}>
    <button type="button" className="sf-submit" style={{background:"#a32626",color:"white"}} onClick={() => setOpen(true)}>Clear All Data</button>
    {open && <div role="dialog" aria-label="Confirm database reset" style={{border:"1px solid #a32626",borderRadius:8,padding:16,marginTop:12}}>
      <strong>Permanent database reset</strong>
      <p>All business records, master data and history will be deleted. Users, roles and permissions will remain. User plant assignments will be cleared. Back up the database and stop other users' operations before continuing.</p>
      <label>Type CLEAR ALL DATA to confirm</label>
      <input aria-label="Reset confirmation" value={confirmation} onChange={e=>setConfirmation(e.target.value)} disabled={busy} style={{display:"block",margin:"8px 0",padding:8}} />
      {error && <p role="alert">{error}</p>}
      <button type="button" className="sf-submit" style={{background:"#a32626",color:"white",marginRight:8}} disabled={busy || confirmation !== "CLEAR ALL DATA"} onClick={reset}>{busy ? "Clearing…" : "Permanently clear data"}</button>
      <button type="button" disabled={busy} onClick={()=>{setOpen(false);setConfirmation("");setError("");}}>Cancel</button>
    </div>}
  </div>;
}
