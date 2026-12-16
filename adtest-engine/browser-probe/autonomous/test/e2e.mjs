import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { runAutonomous } from "../agent.mjs";

test("autonomous browser runs a local journey, blocks off-scope requests and writes evidence", async () => {
  const server=createServer((req,res)=>{
    if(req.url!=="/journey"){res.writeHead(404);res.end();return;}
    res.writeHead(200,{"content-type":"text/html"});
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <form id="f"><input name="name"><button>Continue</button></form><p id="result">Waiting</p>
      <script>
        fetch("https://outside.invalid/telemetry").catch(()=>{});
        document.querySelector("#f").addEventListener("submit",e=>{
          e.preventDefault();document.querySelector("#result").textContent="Hello "+document.querySelector("[name=name]").value;
        });
      </script>`);
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const address=server.address(); const origin=`http://127.0.0.1:${address.port}`;
  const outDir=fs.mkdtempSync(path.join(os.tmpdir(),"chase-autonomous-e2e-"));
  try {
    const result=await runAutonomous({
      runId:"e2e-local-run",
      outDir,
      scope:{authorised:true,authorization_ref:"local-fixture-test",expires_at:new Date(Date.now()+60000).toISOString(),
        allowed_origins:[origin],limits:{max_steps:10,max_runtime_seconds:60,max_accounts:0}},
      journey:{steps:[
        {action:"goto",url:origin+"/journey"},
        {action:"fill",selector:"input[name=name]",value:"Chase"},
        {action:"click",selector:"button"},
        {action:"assertText",selector:"#result",text:"Hello Chase"},
        {action:"screenshot"}
      ]}
    });
    assert.equal(result.status,"passed",JSON.stringify(result));
    assert.equal(result.automation_disclosed,true);
    assert.equal(result.synthetic_activity,true);
    assert.equal(result.out_of_scope_request_blocked,true,"off-scope request should be blocked");
    assert.ok(fs.existsSync(path.join(outDir,"evidence.json")));
    assert.ok(fs.existsSync(path.join(outDir,"final.png")));
    assert.ok(fs.existsSync(path.join(outDir,"step-5.png")));
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(outDir,{recursive:true,force:true});
  }
});
