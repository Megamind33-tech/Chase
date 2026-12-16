import {spawnSync} from "node:child_process";
const r=spawnSync(process.execPath,["--test","autonomous/test/agent.test.mjs"],{stdio:"inherit"});process.exit(r.status??1);
