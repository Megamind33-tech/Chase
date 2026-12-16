export class OwnedDomainInbox {
  constructor({endpoint,token,domain}) {
    if (!endpoint || !token || !domain) throw new Error("Owned-domain inbox API configuration is required");
    const u = new URL(endpoint);
    if (u.protocol !== "https:" && !["localhost","127.0.0.1"].includes(u.hostname)) throw new Error("Inbox API must use HTTPS");
    this.endpoint=u.toString().replace(/\/$/,""); this.token=token; this.domain=domain.toLowerCase();
  }
  async waitForMessage(email,{timeoutMs=90000,pollMs=3000,fetchImpl=fetch}={}) {
    if (!email.toLowerCase().endsWith("@" + this.domain)) throw new Error("Inbox address is outside configured owned domain");
    const end=Date.now()+timeoutMs;
    while(Date.now()<end) {
      const u=new URL(this.endpoint); u.searchParams.set("to",email);
      const r=await fetchImpl(u,{headers:{authorization:"Bearer "+this.token,accept:"application/json"}});
      if(!r.ok) throw new Error("Inbox API HTTP "+r.status);
      const data=await r.json(); const msg=(data.messages??[]).sort((a,b)=>Date.parse(b.received_at??0)-Date.parse(a.received_at??0))[0];
      if(msg) return msg;
      await new Promise(resolve=>setTimeout(resolve,pollMs));
    }
    throw new Error("Timed out waiting for verification email");
  }
}
