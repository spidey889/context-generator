const assert = require("node:assert/strict");
const { loadTransferFlow } = require("./transfer-flow");

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function controlledHistoryReads() {
  const started = deferred(), aborted = deferred(), cleaned = deferred(), replacement = deferred(), released = deferred();
  let reads = 0, cancelMessage;
  return {
    async hold(signal) {
      if (++reads === 1) {
        await new Promise(resolve => {
          signal.addEventListener("abort", resolve, { once: true });
          started.resolve();
        });
        aborted.resolve(signal.reason);
        await cleaned.promise;
        throw new Error("The abandoned native response was aborted.");
      }
      if (reads === 2) { replacement.resolve(signal); await released.promise; }
    },
    observe(message) { if (message.type === "cancel_capture") cancelMessage = message; },
    async verify(platform, { window, location }, expectedText) {
      const flow = loadTransferFlow({ window: Object.assign(window, { location }), currentPlatform: { id: platform },
        claudeJsonCaptureEnabled: true, networkJsonCaptureEnabled: true });
      flow.startPickerJsonCapture();
      const abandoned = flow.pickerJsonCapture.promise;
      await started.promise;

      flow.clearPickerJsonCapture();
      flow.startPickerJsonCapture();
      const kept = flow.takePickerJsonCapture(platform === "grok" ? location.href : location.pathname);
      assert.equal(await aborted.promise, "capture_cancelled");
      assert.equal(reads, 1, "the replacement waits for native cleanup, not the old response");
      cleaned.resolve();
      assert.equal((await abandoned).capture, undefined);

      const replacementSignal = await replacement.promise;
      // A delayed cancel from the previous picker must not affect the claimed read.
      window.postMessage(cancelMessage, location.origin);
      await new Promise(setImmediate);
      assert.equal(replacementSignal.aborted, false);
      released.resolve();
      assert.equal((await kept).text, expectedText);
    }
  };
}
module.exports = { controlledHistoryReads };
