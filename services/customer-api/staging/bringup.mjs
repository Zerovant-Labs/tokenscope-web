#!/usr/bin/env node
// One scripted staging bring-up (loopback, disposable keys, pinned and checksum-verified downloads).
// Usage: node staging/bringup.mjs <fetch|up|seed|link|check|rehearse|status|ports|down|reset>   Guide: staging/staging-bringup.md
import { commands as later } from './commands.mjs';
import { down, fetchAll, ports, reset, status, up } from './stack.mjs';

const commands = { fetch: fetchAll, up, down, status, ports, reset, ...later };
const command = commands[process.argv[2]];
if (!command) { console.error(`usage: node staging/bringup.mjs <${Object.keys(commands).join('|')}>`); process.exit(2); }
try { await command(); } catch (error) { console.error(`Failed: ${error.message}`); process.exit(1); }
