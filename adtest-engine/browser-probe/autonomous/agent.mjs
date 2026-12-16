import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { validateScope,validateJourney,assertAllowedUrl } from "./scope.mjs";
import { generateTestIdentity,encryptIdentity } from "./identity-factory.mjs";
import { OwnedDomainInbox } from "./inbox-client.mjs";
const CAPTCHA = 'iframe[src*="captcha"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"],[class*="captcha"],[id*="captcha"],[data-sitekey]';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function runAutonomous({scope:rawScope,journey,runId,outDir=path.resolve("artifacts",runId),shouldStop=async()=>false}) {
  const scope=validateScope(rawScope); validateJourney(journey,scope);
  if(!runId || !/^[a-z0-9_-]{3,80}$/i.test(runId)) throw new Error("runId must be 3..80 safe characters");
  fs.mkdirSync(outDir,{recursive:true});
  const started=Date.now(), evidence={run_id:runId,mode:"autonomous_authorised",automation_disclosed:true,scope_ref:scope.authorization_ref,started_at:new Date(started).toISOString(),steps:[],status:"running",synthetic_activity:true};
  let identity=null,browser=null,context=null,page=null;
  try {
    if(journey.create_test_account===true) {
      if(scope.limits.max_accounts<1) throw new Error("Authorised scope does not permit test accounts");
      if(!process.env.CHASE_TEST_EMAIL_DOMAIN || !process.env.CHASE_VAULT_KEY) throw new Error("Owned-domain email and CHASE_VAULT_KEY are required");
      identity=generateTestIdentity(process.env.CHASE_TEST_EMAIL_DOMAIN,runId);
      const vault=encryptIdentity(identity,process.env.CHASE_VAULT_KEY), vaultPath=path.join(outDir,"identity.vault.json");
      fs.writeFileSync(vaultPath,JSON.stringify(vault,null,2),{mode:0o600,flag:"wx"});
      evidence.test_identity={email:identity.email,vault_file:path.basename(vaultPath),credentials_encrypted:true};
    }
    browser=await chromium.launch({headless:process.env.CHASE_HEADLESS!=="0"});
    context=await browser.newContext({acceptDownloads:false}); page=await context.newPage(); page.setDefaultTimeout(15000);
    let blockedRequests=0;
    await context.route("**/*",async route=>{
      const requestUrl=route.request().url();
      if(requestUrl.startsWith("data:") || requestUrl.startsWith("blob:") || requestUrl==="about:blank") return route.continue();
      try { assertAllowedUrl(requestUrl,scope); await route.continue(); }
      catch { blockedRequests++; evidence.out_of_scope_request_blocked=true; await route.abort("blockedbyclient"); }
    });
    for(const [i,s] of journey.steps.entries()) {
      if((Date.now()-started)/1000>scope.limits.max_runtime_seconds) throw new Error("Authorised runtime limit reached");
      if(Date.parse(scope.expires_at)<=Date.now()) { evidence.status="stopped"; evidence.stop_reason="authorisation scope expired"; break; }
      const stop = await shouldStop();
      if(stop === true || stop?.stop) { evidence.status="stopped"; evidence.stop_reason=stop?.reason ?? "stop requested"; break; }
      const record={index:i+1,action:s.action,started_at:new Date().toISOString()};
      if(await page.locator(CAPTCHA).count().catch(()=>0)>0) {
        record.result="verification_required"; record.note="CAPTCHA detected; no bypass or automated solving attempted.";
        evidence.steps.push(record); evidence.status="verification_required"; break;
      }
      try {
        switch(s.action) {
          case "goto": assertAllowedUrl(s.url,scope); {const response=await page.goto(s.url,{waitUntil:"domcontentloaded"});record.http_status=response?.status()??null;record.final_url=page.url();} break;
          case "click": await page.locator(s.selector).first().click(); break;
          case "fill": {let v=s.value;if(v==="$TEST_EMAIL"){if(!identity)throw new Error("No authorised test identity");v=identity.email;}if(v==="$TEST_PASSWORD"){if(!identity)throw new Error("No authorised test identity");v=identity.password;}await page.locator(s.selector).first().fill(String(v??""));} break;
          case "select": await page.locator(s.selector).first().selectOption(String(s.value)); break;
          case "check": await page.locator(s.selector).first().check(); break;
          case "wait": await sleep(s.ms); break;
          case "assertText": {const actual=await page.locator(s.selector).first().innerText();if(!actual.includes(s.text))throw new Error("Expected text not found: "+s.text);record.observed_text=actual.slice(0,500);} break;
          case "assertVisible": await page.locator(s.selector).first().waitFor({state:"visible"}); break;
          case "screenshot": {const name="step-"+(i+1)+".png";await page.screenshot({path:path.join(outDir,name),fullPage:true});record.screenshot=name;} break;
        }
        record.result="passed"; record.completed_at=new Date().toISOString(); evidence.steps.push(record);
        if(await page.locator(CAPTCHA).count().catch(()=>0)>0) {
          evidence.steps.push({index:i+1,action:"verification_check",result:"verification_required",note:"CAPTCHA or verification challenge detected; no bypass attempted."});
          evidence.status="verification_required"; break;
        }
      } catch(error) {record.result="failed";record.error=String(error.message).slice(0,500);evidence.steps.push(record);throw error;}
    }
    if(evidence.status==="running") evidence.status=evidence.steps.every(s=>s.result==="passed")?"passed":"failed";
    if(journey.verify_email===true && identity && evidence.status==="passed") {
      const inbox=new OwnedDomainInbox({endpoint:process.env.CHASE_INBOX_API_URL,token:process.env.CHASE_INBOX_API_TOKEN,domain:process.env.CHASE_TEST_EMAIL_DOMAIN});
      const msg=await inbox.waitForMessage(identity.email), body=[msg.text,msg.html].filter(Boolean).join("\n");
      const links=[...body.matchAll(/https?:\/\/[^\s"'<>]+/g)].map(m=>m[0].replace(/&amp;/g,"&"));
      const link=links.find(v=>{try{return scope.allowed_origins.includes(new URL(v).origin)}catch{return false}});
      if(!link)throw new Error("No same-scope verification link found in owned-domain inbox");
      assertAllowedUrl(link,scope); const response=await page.goto(link,{waitUntil:"domcontentloaded"});
      evidence.email_verification={completed:true,http_status:response?.status()??null,same_scope_link:true};
    }
    await page.screenshot({path:path.join(outDir,"final.png"),fullPage:true}).catch(()=>{});
    evidence.final_url=page.url(); evidence.blocked_out_of_scope_requests=blockedRequests;
  } catch(error) {evidence.status="failed";evidence.error=String(error.message).slice(0,1000);}
  finally {
    await context?.close().catch(()=>{});await browser?.close().catch(()=>{});
    evidence.completed_at=new Date().toISOString();evidence.duration_ms=Date.now()-started;
    fs.writeFileSync(path.join(outDir,"evidence.json"),JSON.stringify(evidence,null,2),{mode:0o600});
  }
  return evidence;
}
