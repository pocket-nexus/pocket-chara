#!/usr/bin/env node
// Compatibility entry point for existing scripts. New callers use tools/decompose.mjs.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCLI } from "./decompose.mjs";
export { decompose } from "./decompose.mjs";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runCLI();
