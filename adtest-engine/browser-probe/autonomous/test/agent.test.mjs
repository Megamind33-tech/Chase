import test from "node:test";
import assert from "node:assert/strict";
import {validateScope,validateJourney,assertAllowedUrl} from "../scope.mjs";
import {generateTestIdentity,encryptIdentity} from "../identity-factory.mjs";
const scope=()=>({authorised:true,authorization_ref:"client-sow-44",expires_at:new Date(Date.now()+60000).toISOString(),allowed_origins:["https://staging.example.test"],limits:{max_steps:10,max_runtime_seconds:120,max_accounts:1}});
test("rejects missing and expired authorisation",()=>{assert.throws(()=>validateScope({}),/authorised/);const s=scope();s.expires_at=new Date(Date.now()-1000).toISOString();assert.throws(()=>validateScope(s),/future expires_at/);});
test("enforces exact origin allowlist",()=>{const s=validateScope(scope());assert.doesNotThrow(()=>assertAllowedUrl("https://staging.example.test/login",s));assert.throws(()=>assertAllowedUrl("https://staging.example.test.evil.invalid",s),/out-of-scope/);assert.throws(()=>validateJourney({steps:[{action:"goto",url:"https://evil.invalid"}]},s),/out-of-scope/);});
test("limits steps and rejects unsupported actions",()=>{const s=validateScope(scope());assert.throws(()=>validateJourney({steps:Array(11).fill({action:"wait",ms:1})},s),/step limit/);assert.throws(()=>validateJourney({steps:[{action:"solveCaptcha"}]},s),/Unsupported action/);});
test("generates owned-domain aliases and encrypted credentials",()=>{const id=generateTestIdentity("qa.example.test","run-123");assert.match(id.email,/^chase\+run123-[a-z0-9_-]+@qa\.example\.test$/);assert.ok(id.password.length>=30);const vault=encryptIdentity(id,Buffer.alloc(32,7).toString("base64"));assert.equal(vault.algorithm,"aes-256-gcm");assert.throws(()=>encryptIdentity(id,""),/CHASE_VAULT_KEY/);});
