// Maintainer-only reproducibility tool; users load the checked-in bundles.
const path = require("node:path");
const esbuild = require("esbuild");
const output = path.resolve(__dirname, "../../extension/posthog-local");
Promise.all(["record.js", "capture.js"].map(file => esbuild.build({
  entryPoints: [path.join(__dirname, file)], outfile: path.join(output, file), bundle: true,
  platform: "browser", format: "iife", target: "chrome120", minify: true, legalComments: "eof",
  define: { __LOCAL_SMOKE__: "false" }
}))).catch(error => { console.error(error); process.exitCode = 1; });
