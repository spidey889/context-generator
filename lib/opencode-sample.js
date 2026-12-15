const { validateSummarizeRequest } = require("../api/request-security");

// Fixed synthetic data only. Never take CLI input from the caller.
function sample(index = 0, target = 350000) {
  const messages = [];
  // Track the serialized length incrementally to avoid rebuilding a multi-MB chat in the loop.
  let length = "ChatGPT conversation:".length;
  const add = (role, text) => {
    messages.push({ role, text });
    length += (role === "user" ? "\n\nUser: " : "\n\nAssistant: ").length + text.length;
  };
  const validate = () => validateSummarizeRequest({ headers: {"content-type":"application/json"}, body: {platform:"ChatGPT", messages} });
  const middle = index ? batchChat(index, add, validate) : archiveChat(add, () => length, target);
  const gap = target - length;
  const padding = index ? " Keep the original notes available for the next team review." : " Keep a working copy separate from the archive master and document any corrections in the review ledger.";
  const extra = Math.floor(gap / padding.length);
  for (let n = 0; n < extra; n++) messages[3 + n*2].text += padding;
  for (let n = 0; n < gap % padding.length; n++) messages[301 + n*2].text += " ";
  // Only this fixed, server-generated fixture exceeds the public request limit.
  const data = [2000000, 3000000, 3250000, 3500000, 4000000].includes(target) && index === 0 ? {
    ok: true, platform: "ChatGPT", messages,
    conversation: "ChatGPT conversation:\n\n" + messages.map(m => (m.role === "user" ? "User: " : "Assistant: ") + m.text).join("\n\n")
  } : validate();
  if (!data.ok || data.conversation.length !== target || !middle) throw Error("Invalid sample");
  const api = require("../api/summarize").__test;
  const profile = api.getSummaryProfile(data.conversation);
  const prompt = api.getInitialSummaryMessages(data.conversation, profile, data).map(m => m.content).join("\n\n");
  return { prompt, chars: data.conversation.length, turns: messages.length, check(text) {
    return { words: api.countWords(text), rejection: api.getSummaryContentRejectionReason(text, profile) || null,
      structure: api.validateContextCarrySummary(text, profile).ok };
  }};
}
function archiveChat(add, getLength, target) {
  add("user", "I am Mira, volunteer coordinator for the Copper Finch oral history archive. We must never publish a recording without written consent. Keep the handover in plain English.");
  add("assistant", "Understood. I will keep internal review notes separate from public descriptions.");
  const places = ["railway station", "market hall", "river ferry", "library", "textile mill", "town gardens", "theatre", "corner shop", "canal bridge", "post office", "print works"];
  const subjects = ["first day on the job", "change of ownership", "summer celebrations", "winter closure", "weekly deliveries", "move to a new site", "morning routines"];
  const issues = ["an uncertain date", "two similar voices", "an incomplete place name", "an inaudible introduction", "an unidentified interviewer"];
  let middle = false;
  for (let i = 1; i <= 8000; i++) {
    const place = places[i % places.length], topic = subjects[i % subjects.length], issue = issues[i % issues.length];
    add("user", "Review tape " + i + " from the " + place + " collection. It covers the " + topic + " around " + (1930+i%68) + ". The previous cataloguer flagged " + issue + ". What should we record in the internal index? Keep these examples separate from project decisions.");
    add("assistant", "For item " + i + ", describe the " + topic + " at the " + place + " in the speaker's own terms. Mark the year as approximate and note " + issue + " in the review column. Preserve the original audio. Check the accession sheet against the interview log before updating the index.");
    if (i % 10) continue;
    const size = getLength();
    if (!middle && size >= target / 2 - 2000) {
      add("user", "Final project decision for all tapes: we chose the Lantern shelf system and rejected the Birch system. Retain this decision in the project handover.");
      add("assistant", "Confirmed. The catalogue will use Lantern across all collections.");
      middle = true;
    }
    if (size > target - 6000) break;
  }
  add("user", "That finishes our sample review. The only pending task is to draft a short email to Rowan requesting the missing release for tape 47. Do not send it. No further sample reviews are needed.");
  return middle;
}

// Fixed scenarios with separate facts near the start, midpoint and end.
const scenarios = [
  ["Nadia", "community garden", "planting bed", "drip irrigation", "a shaded corner", "soil moisture", "Clover", "Jonas", "confirm the compost delivery"],
  ["Felix", "film festival", "screening", "audience seating", "a late start", "ticket count", "Prism", "Elena", "approve the closing credits"],
  ["Anika", "cycling club", "route", "rest stops", "a flooded path", "ride distance", "Summit", "Hugo", "check the bridge reopening date"],
  ["Mateo", "bakery", "recipe", "overnight proofing", "a missing ingredient", "dough temperature", "Brioche", "Leila", "verify next week's flour order"],
  ["Freya", "choir", "rehearsal", "vocal warmups", "a room change", "attendance", "Cadence", "Oscar", "reserve the recital hall"]
];

function batchChat(index, add, validate) {
  const [owner, project, item, topic, issue, metric, decision, contact, action] = scenarios[index - 1];
  add("user", "I am " + owner + ", coordinator of the " + project + ". Keep all our internal notes private. I want a plain English handover for my successor.");
  add("assistant", "I will separate final decisions from examples and avoid sharing notes.");
  let decided = false;
  for (let i = 1; i <= 900; i++) {
    const month = ["March", "April", "May", "June", "July", "August", "September"][i % 7];
    const team = ["east", "north", "central", "south", "west"][i % 5];
    add("user", "For " + item + " " + i + " the " + team + " team reported " + issue + " on " + month + " " + (i % 28 + 1) + ". We are reviewing " + topic + ". How should we record the " + metric + " when the initial report differs from the follow-up? This is a practice case.");
    add("assistant", "Keep both observations for " + item + " " + i + " with their dates. Ask the " + team + " lead to verify the " + metric + " against the original record. Record " + issue + " as a possible factor rather than a confirmed cause. Do not revise the " + topic + " plan based on this single example.");
    if (i % 10) continue;
    const length = validate().conversation.length;
    if (!decided && length >= 173000) {
      add("user", "Final decision for the entire project: we adopted the " + decision + " plan effective immediately. The old plan is retired. Include this in the handover.");
      add("assistant", "Confirmed. The " + decision + " plan is now in force.");
      decided = true;
    }
    if (length > 344000) break;
  }
  add("user", "All practice cases are complete. The only remaining task is to draft a note to " + contact + " asking them to " + action + ". Do not send it.");
  return decided;
}

module.exports = sample;
