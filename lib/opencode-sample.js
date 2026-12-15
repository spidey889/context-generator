const { validateSummarizeRequest } = require("../api/request-security");

// Fixed synthetic data only. Never take CLI input from the caller.
function sample() {
  const messages = [];
  const add = (role, text) => messages.push({ role, text });
  add("user", "I am Mira, volunteer coordinator for the Copper Finch oral history archive. We must never publish a recording without written consent. Keep the handover in plain English.");
  add("assistant", "Understood. I will keep internal review notes separate from public descriptions.");
  const places = ["railway station", "market hall", "river ferry", "library", "textile mill", "town gardens", "theatre", "corner shop", "canal bridge", "post office", "print works"];
  const subjects = ["first day on the job", "change of ownership", "summer celebrations", "winter closure", "weekly deliveries", "move to a new site", "morning routines"];
  const issues = ["an uncertain date", "two similar voices", "an incomplete place name", "an inaudible introduction", "an unidentified interviewer"];
  const validate = () => validateSummarizeRequest({ headers: {"content-type":"application/json"}, body: {platform:"ChatGPT", messages} });
  let middle = false;
  for (let i = 1; i <= 800; i++) {
    const place = places[i % places.length], topic = subjects[i % subjects.length], issue = issues[i % issues.length];
    add("user", "Review tape " + i + " from the " + place + " collection. It covers the " + topic + " around " + (1930+i%68) + ". The previous cataloguer flagged " + issue + ". What should we record in the internal index? Keep these examples separate from project decisions.");
    add("assistant", "For item " + i + ", describe the " + topic + " at the " + place + " in the speaker's own terms. Mark the year as approximate and note " + issue + " in the review column. Preserve the original audio. Check the accession sheet against the interview log before updating the index.");
    if (i % 10) continue;
    const size = validate().conversation.length;
    if (!middle && size >= 173000) {
      add("user", "Final project decision for all tapes: we chose the Lantern shelf system and rejected the Birch system. Retain this decision in the project handover.");
      add("assistant", "Confirmed. The catalogue will use Lantern across all collections.");
      middle = true;
    }
    if (size > 344000) break;
  }
  add("user", "That finishes our sample review. The only pending task is to draft a short email to Rowan requesting the missing release for tape 47. Do not send it. No further sample reviews are needed.");
  const gap = 350000 - validate().conversation.length;
  const padding = " Keep a working copy separate from the archive master and document any corrections in the review ledger.";
  const extra = Math.floor(gap / padding.length);
  for (let n = 0; n < extra; n++) messages[3 + n*2].text += padding;
  for (let n = 0; n < gap % padding.length; n++) messages[301 + n*2].text += " ";
  const data = validate();
  if (!data.ok || data.conversation.length !== 350000 || !middle) throw Error("Invalid sample");
  const api = require("../api/summarize").__test;
  const profile = api.getSummaryProfile(data.conversation);
  const prompt = api.getInitialSummaryMessages(data.conversation, profile, data).map(m => m.content).join("\n\n");
  return { prompt, chars: data.conversation.length, turns: messages.length, check(text) {
    return { words: api.countWords(text), rejection: api.getSummaryContentRejectionReason(text, profile) || null,
      structure: api.validateContextCarrySummary(text, profile).ok };
  }};
}
module.exports = sample;
