import fs from "node:fs";
import path from "node:path";
import {runAutonomous} from "./agent.mjs";
const file=process.argv[2];
if(!file){console.error("Usage: npm run autonomous -- <journey.json>");process.exit(2);}
const config=JSON.parse(fs.readFileSync(file,"utf8"));
const result=await runAutonomous({...config,outDir:config.outDir??path.resolve("artifacts",config.runId)});
console.log(JSON.stringify(result,null,2));
if(!["passed","verification_required"].includes(result.status))process.exitCode=1;
