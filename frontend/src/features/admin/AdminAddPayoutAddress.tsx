import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/button";
import { adminText } from "../../lib/admin-i18n";
import { createAdminPayoutAddress, getAdminPayoutAddressNetworks, type AdminPayoutAddress } from "../../lib/api";

const fields=[
  ["account_holder","Account holder",120,true],["bank_name","Bank name",120,true],
  ["account_number","Local account number",34,false],["iban","IBAN",42,false],
  ["country","Country code",2,false],["routing_number","Routing number",9,false],
  ["swift","SWIFT / BIC",11,false],["bank_address","Bank address",240,false],
] as const;
const inputStyle="block min-h-11 w-full min-w-0 rounded-lg border border-brand-border bg-brand-surface px-3 py-2 text-sm text-brand-text";

export function AdminAddPayoutAddress({uid,token,onSaved}:{uid:string;token:string;onSaved:(address:AdminPayoutAddress, notice:string)=>void}){
  const [kind,setKind]=useState<"bank"|"crypto"|null>(null);
  const [networks,setNetworks]=useState<Record<string,string[]>>({});
  const [networkState,setNetworkState]=useState<"loading"|"ready"|"error">("loading");
  const [draft,setDraft]=useState<Record<string,string>>({});
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;}},[]);
  useEffect(()=>{
    if(kind!=="crypto")return;
    const controller=new AbortController();
    setNetworkState("loading");
    getAdminPayoutAddressNetworks(token,controller.signal).then(data=>{
      if(controller.signal.aborted)return;
      setNetworks(data.allowed_networks);
      setNetworkState("ready");
    }).catch(()=>{if(!controller.signal.aborted)setNetworkState("error");});
    return()=>controller.abort();
  },[kind,token]);

  const change=(key:string,value:string)=>setDraft(current=>({...current,[key]:value,...(key==="coin"?{network:""}:{})}));
  const choose=(type:"bank"|"crypto"|null)=>{if(!lock.current){setKind(type);setDraft({});setError("");}};
  const submit=async(event:FormEvent<HTMLFormElement>)=>{
    event.preventDefault();
    if(!kind||lock.current||!draft.reason?.trim())return;
    if(kind==="bank"&&!draft.account_number?.trim()&&!draft.iban?.trim()){
      setError("Enter an account number or IBAN.");return;
    }
    if(kind==="crypto"&&(!draft.coin||!networks[draft.coin]?.includes(draft.network)||!draft.address?.trim()))return;
    lock.current=true;setBusy(true);setError("");
    try{
      const result=await createAdminPayoutAddress(token,{...draft,uid,type:kind});
      if(!mounted.current)return;
      if(result.address.uid!==uid)throw Error("Saved payout destination could not be verified.");
      onSaved(result.address,result.duplicate?"This payout destination is already saved.":result.audit_sync_pending?"Payout destination saved; audit delivery is pending.":"Payout destination saved.");
      setDraft({});setKind(null);
    }catch(reason){
      if(mounted.current)setError(reason instanceof Error?reason.message:"Saving was not confirmed. Refresh the address book before retrying.");
    }finally{
      lock.current=false;
      if(mounted.current)setBusy(false);
    }
  };

  return <div className="space-y-3">
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" variant={kind==="bank"?"default":"outline"} aria-pressed={kind==="bank"} disabled={busy} onClick={()=>choose("bank")}>{adminText("Add bank card")}</Button>
      <Button type="button" size="sm" variant={kind==="crypto"?"default":"outline"} aria-pressed={kind==="crypto"} disabled={busy} onClick={()=>choose("crypto")}>{adminText("Add crypto address")}</Button>
    </div>
    {kind?<form onSubmit={submit} className="space-y-3 border-t border-brand-border pt-3" aria-busy={busy}>
      <p className="break-all text-xs text-brand-text-muted">UID {uid}</p>
      {kind==="bank"?<div className="grid gap-3 sm:grid-cols-2">{fields.map(([k,label,length,required])=><label key={k} className="min-w-0 space-y-1 text-sm">
        <span>{adminText(label)}</span><input className={inputStyle} required={required} maxLength={length} disabled={busy} value={draft[k]||""} onChange={e=>change(k,e.target.value)}/>
      </label>)}</div>:<div className="grid gap-3 sm:grid-cols-2">
        {networkState==="error"?<p role="alert" className="text-sm text-brand-danger sm:col-span-2">{adminText("Withdrawal networks could not be loaded.")}</p>:null}
        <label className="min-w-0 space-y-1 text-sm"><span>{adminText("Coin")}</span><select className={inputStyle} value={draft.coin||""} required disabled={busy||networkState!=="ready"} onChange={e=>change("coin",e.target.value)}>
          <option value="">—</option>{Object.keys(networks).filter(c=>networks[c].length>0).sort().map(c=><option key={c} value={c}>{c}</option>)}</select></label>
        <label className="min-w-0 space-y-1 text-sm"><span>{adminText("Network")}</span><select className={inputStyle} required value={draft.network||""} disabled={busy||!draft.coin} onChange={e=>change("network",e.target.value)}>
          <option value="">—</option>{(networks[draft.coin]||[]).map(n=><option key={n} value={n}>{n}</option>)}</select></label>
        <label className="min-w-0 space-y-1 text-sm sm:col-span-2"><span>{adminText("Crypto address")}</span><input className={inputStyle} required value={draft.address||""} maxLength={120} disabled={busy} onChange={e=>change("address",e.target.value)}/></label>
      </div>}
      <label className="block space-y-1 text-sm"><span>{adminText("Reason for change (required)")}</span><textarea className={inputStyle} value={draft.reason||""} required maxLength={200} rows={2} disabled={busy} onChange={e=>change("reason",e.target.value)}/></label>
      {error?<p className="text-sm text-brand-danger" role="alert">{adminText(error)}</p>:null}
      <div className="flex flex-wrap gap-2"><Button type="submit" size="sm" disabled={busy||!draft.reason?.trim()||(kind==="crypto"&&networkState!=="ready")}>{adminText("Save payout destination")}</Button>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>choose(null)}>{adminText("Cancel")}</Button></div>
    </form>:null}
  </div>;
}
