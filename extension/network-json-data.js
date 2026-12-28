(() => {
  class CaptureError extends Error {
    constructor(reason, captureFailureReason = "incomplete", captureDetail = "incomplete_history", jsonFailureCheck, incompleteReason) {
      super(reason);
      this.captureFailureReason = reason === "size" ? "size_limit" : captureFailureReason;
      this.captureDetail = reason === "size" ? "size_limit" : captureFailureReason === "unsupported" ? "unsupported_content" : captureDetail;
      this.jsonFailureCheck = jsonFailureCheck;
      this.jsonIncompleteReason = incompleteReason;
    }
  }
  const fail = (reason, captureFailureReason, detail, check) => { throw new CaptureError(reason, captureFailureReason, detail, check); };
  const incomplete = (reason, check) => { throw new CaptureError(reason, undefined, undefined, undefined, check); };
  const complete = value => {
    if (!value || typeof value !== "object") return;
    for (const key of ["has_more", "has_next_page", "has_previous_page", "is_partial", "is_incomplete", "is_truncated", "partial", "truncated", "incomplete", "missing_messages", "next_cursor", "previous_cursor", "hasMore", "hasNextPage", "hasPreviousPage", "isPartial", "isIncomplete", "isTruncated", "missingMessages", "nextCursor", "previousCursor"]) {
      const flag = value[key];
      if (flag != null && flag !== false && flag !== 0 && flag !== "" && !(Array.isArray(flag) && !flag.length)) incomplete("Incomplete history was returned.", `metadata_${key}`);
    }
    // A textual false carries the same explicit warning as the boolean value.
    for (const key of ["is_complete", "complete", "isComplete"]) {
      const flag = value[key];
      if (flag === false || (typeof flag === "string" && flag.trim().toLowerCase() === "false")) incomplete("Incomplete history was returned.", `metadata_${key}`);
    }
  };
  const transcript = (name, turns, excludedContentTypes = new Set(), metrics) => {
    if (!turns.length) fail("No usable user or assistant text was found.", undefined, "missing_text");
    const text = `${name} conversation:\n\n${turns.map(turn => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`).join("\n\n")}`;
    metrics?.set({ selected_turns: turns.length });
    if (metrics ? !metrics.transcript(text) : text.length > 8000000 || new TextEncoder().encode(text).length > 32000000) fail("size");
    return { text, messages: turns, messageTurnCount: turns.length, excludedContentTypes: [...excludedContentTypes].sort() };
  };
  const turn = (role, parts) => parts.filter(text => typeof text === "string" && text.trim()).length
    ? [{ role: role === "User" ? "user" : "assistant", text: parts.filter(text => typeof text === "string" && text.trim()).join("\n\n") }] : [];
  const chain = (items, leaf, idKey, parentKey, { externalRoot = false, selectedOnly = false } = {}) => {
    if (!Array.isArray(items) || !items.length) incomplete("The conversation history is missing.", "history_missing");
    const mapping = new Map();
    const duplicateIds = new Set();
    for (const item of items) {
      const id = item?.[idKey];
      if (typeof id !== "string" && !Number.isSafeInteger(id)) {
        if (selectedOnly) continue;
        fail("Invalid or duplicate message IDs were returned.", undefined, "invalid_branch");
      }
      if (mapping.has(id)) {
        if (!selectedOnly) fail("Invalid or duplicate message IDs were returned.", undefined, "invalid_branch", "duplicate_id");
        duplicateIds.add(id);
        continue;
      }
      if (!externalRoot && !selectedOnly && !Object.hasOwn(item, parentKey)) fail("Invalid or duplicate message IDs were returned.", undefined, "invalid_branch");
      mapping.set(id, item);
    }
    let externalRootParent = null;
    if (externalRoot) {
      // Real native samples use an omitted UUIDv5 starting marker, while own
      // message IDs are UUIDv4. A missing ordinary parent is lost history, not
      // a synthetic root. Unknown marker shapes fail into normal capture.
      // The UUID shape is a compatibility guard, not proof of server completeness.
      // Keep selected nodes and human starting points in root checks. Broken
      // unused assistant replies must not invalidate the selected path; selected
      // orphan replies and genuinely competing human roots must still fail.
      const selectedIds = new Set();
      let selectedId = leaf;
      while (mapping.has(selectedId) && !selectedIds.has(selectedId)) {
        selectedIds.add(selectedId);
        selectedId = mapping.get(selectedId)[parentKey];
      }
      const rootItems = items.filter(item => item.sender === "human" || selectedIds.has(item[idKey]));
      const roots = rootItems.filter(item => Object.hasOwn(item, parentKey) && item[parentKey] !== null && !mapping.has(item[parentKey]));
      if (roots.length) {
        const parent = roots[0][parentKey];
        if (typeof parent !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parent)
          || rootItems.some(item => item[parentKey] === null)
          || roots.some(item => item.sender !== "human" || item[parentKey] !== parent)) {
          fail("A parent message is missing from the history.", undefined, "parent_missing");
        }
        externalRootParent = parent;
      }
    }
    const branch = [], seen = new Set();
    let id = leaf;
    while (true) {
      // DeepSeek's explicit current message chooses the path. Unused bad IDs or
      // missing parent fields cannot invalidate it, but any duplicate selected
      // ID remains ambiguous, even when one duplicate is otherwise malformed.
      if (duplicateIds.has(id)) fail("The selected branch contains duplicate message IDs.", undefined, "invalid_branch", "duplicate_id");
      const item = mapping.get(id);
      if (!item || seen.has(id)) fail("A message is missing or the branch contains a cycle.", undefined, "branch_cycle");
      if (!Object.hasOwn(item, parentKey)) fail("A selected message has no parent field.", undefined, "parent_missing");
      seen.add(id); branch.push(item);
      const parent = item[parentKey];
      if (parent === null) break;
      if (externalRootParent !== null && parent === externalRootParent) break;
      if ((typeof parent !== "string" && !Number.isSafeInteger(parent)) || !mapping.has(parent)) fail("A parent message is missing from the history.", undefined, "parent_missing");
      id = parent;
    }
    return branch.reverse();
  };
  const geminiPage = body => {
    if (typeof body !== "string" || !body.startsWith(")]}'") || !body.endsWith("\n")) incomplete("Invalid or truncated Gemini RPC response.", "gemini_rpc_response_invalid");
    const lines = body.slice(4).split("\n").filter(line => line.length);
    if (!lines.length || lines.length % 2) incomplete("A Gemini RPC frame is incomplete.", "gemini_frame_pairs_incomplete");
    const rows = [];
    for (let i = 0; i < lines.length; i += 2) {
      // Native batchexecute lengths include the two terminating newlines and
      // count JavaScript characters, not UTF-8 bytes (verified with Unicode).
      if (!/^\d+$/.test(lines[i]) || Number(lines[i]) !== lines[i + 1].length + 2) incomplete("A Gemini RPC frame is incomplete.", "gemini_frame_length_mismatch");
      const frame = JSON.parse(lines[i + 1]);
      if (!Array.isArray(frame)) incomplete("Invalid Gemini RPC frame.", "gemini_frame_invalid");
      rows.push(...frame);
    }
    const responses = rows.filter(row => row?.[0] === "wrb.fr" && row[1] === "hNvQHb");
    if (responses.length !== 1 || typeof responses[0][2] !== "string" || !rows.some(row => row?.[0] === "e")) incomplete("The Gemini history response is incomplete or failed.", "gemini_history_response_invalid");
    const page = JSON.parse(responses[0][2]);
    if (!Array.isArray(page?.[0]) || (page[1] != null && (typeof page[1] !== "string" || !page[1]))) incomplete("Invalid Gemini history page.", "gemini_history_page_invalid");
    return { turns: page[0], cursor: page[1] ?? null };
  };
  const gemini = (pages, chat, metrics, measureOnly = false) => {
    metrics?.set({ files_supported: 0, files_ignored: 0 });
    if (!Array.isArray(pages) || !pages.length || pages.at(-1).cursor !== null) incomplete("Gemini still has previous history pages.", "gemini_history_pages_remaining");
    const turns = [], seen = new Set();
    const excludedContentTypes = new Set();
    let expected = null, selectedParentCandidate = null, hasText = false;
    for (const page of pages) for (const item of page.turns) {
      if (!Array.isArray(item) || item[0]?.[0] !== `c_${chat}` || typeof item[0][1] !== "string" || seen.has(item[0][1])) fail("Gemini returned a wrong conversation or duplicate turn.", undefined, "invalid_branch");
      const id = item[0][1];
      if (seen.size && id !== expected) fail("A Gemini history turn is missing or out of order.", undefined, "invalid_branch");
      seen.add(id);
      if (item[1] !== null && (item[1]?.[0] !== `c_${chat}` || typeof item[1]?.[1] !== "string")) incomplete("Gemini returned an invalid parent turn.", "gemini_parent_turn_invalid");
      const user = item[2]?.[0]?.[0];
      if (typeof user !== "string") fail("A Gemini user text field is missing or malformed.", undefined, "text_invalid");
      const userParts = [user];
      if (user.trim()) hasText = true;
      // hNvQHb user attachment slot: groups contain descriptors at [4], name at [2].
      // Read this slot only, never recursively collect strings from render/tool data.
      const groups = item[2]?.[0]?.[4];
      let unrecognizedMetadata = groups != null && !Array.isArray(groups);
      if (Array.isArray(groups)) for (const group of groups) {
        if (group == null) continue;
        if (!Array.isArray(group?.[4])) {
          if (!Array.isArray(group) || group.some(value => value != null)) unrecognizedMetadata = true;
          continue;
        }
        for (const file of group[4]) {
          if (file == null) continue;
          if (Array.isArray(file) && typeof file[1] === "number" && typeof file[2] === "string" && file[2].trim()) {
            metrics?.ignored(/\.pdf$/i.test(file[2]) ? "pdf" : "other", /\.(png|jpe?g|gif|webp|svg)$/i.test(file[2]));
            userParts.push(`Attachment: ${JSON.stringify(file[2])}`);
            excludedContentTypes.add("uploads");
          } else unrecognizedMetadata = true;
        }
      }
      if (unrecognizedMetadata) {
        // This optional slot also carries context/media metadata. Unsupported
        // labels must not discard verified own text; keep unknown data excluded.
        excludedContentTypes.add("other");
      }
      const assistant = item[3];
      // The newest prompt can exist before Gemini has produced a response.
      // Preserve that prompt and its verified parents without waiting for text.
      if (seen.size === 1 && (assistant == null || (Array.isArray(assistant?.[0]) && !assistant[0].length))) {
        expected = item[1]?.[1] ?? null;
        selectedParentCandidate = item[1]?.[2] ?? null;
        if (selectedParentCandidate !== null && (typeof selectedParentCandidate !== "string" || !selectedParentCandidate)) incomplete("Gemini returned an invalid parent response.", "gemini_parent_response_invalid");
        turns.unshift(...turn("User", userParts));
        continue;
      }
      if (!Array.isArray(assistant?.[0]) || !assistant[0].length) incomplete("A Gemini response is missing or unfinished.", "gemini_response_missing");
      // hNvQHb often omits assistant[3]. The next chronological turn's parent
      // triple identifies the older candidate actually continued, even across
      // pages. For the newest reply, native candidate order supplies the current
      // response unless the optional explicit selection is present.
      const selected = selectedParentCandidate ?? (typeof assistant[3] === "string" ? assistant[3] : assistant[0][0]?.[0]);
      const matches = assistant[0].filter(candidate => candidate?.[0] === selected);
      const candidate = matches[0];
      if (typeof selected !== "string" || !selected || matches.length !== 1 || !Array.isArray(candidate[1])) incomplete("The selected Gemini response is missing.", "gemini_selected_response_missing");
      expected = item[1]?.[1] ?? null;
      selectedParentCandidate = item[1]?.[2] ?? null;
      if (selectedParentCandidate !== null && (typeof selectedParentCandidate !== "string" || !selectedParentCandidate)) incomplete("Gemini returned an invalid parent response.", "gemini_parent_response_invalid");
      if (candidate[1].some(part => part != null && typeof part !== "string")) excludedContentTypes.add("other");
      // Only the selected response's own text; render blocks duplicate that
      // text and can contain search/tool payloads, so never walk them recursively.
      const assistantText = candidate[1].filter(part => typeof part === "string");
      if (assistantText.some(text => text.trim())) hasText = true;
      turns.unshift(...turn("User", userParts), ...turn("Assistant", assistantText));
    }
    if (expected !== null || !seen.size) fail("Gemini's oldest history turn is missing.", undefined, "parent_missing");
    return transcript("Gemini", hasText ? turns : [], excludedContentTypes, metrics);
  };
  const grokBranch = (data, selected) => {
    complete(data);
    if (!Array.isArray(data?.responseNodes) || !Array.isArray(data.inflightResponses)) incomplete("Grok history is missing.", "grok_history_missing");
    if ([data.total_count, data.totalCount, data.totalResponses].some(count => count != null && (!Number.isSafeInteger(count) || count > data.responseNodes.length))) incomplete("Grok history has missing responses.", "grok_response_count_mismatch");
    const parents = new Set(data.responseNodes.map(node => node.parentResponseId));
    const leaves = data.responseNodes.filter(node => !parents.has(node.responseId));
    const leaf = selected || (leaves.length === 1 ? leaves[0].responseId : null);
    if (!leaf) fail("The active Grok branch could not be identified.", undefined, "invalid_branch");
    return chain(data.responseNodes, leaf, "responseId", "parentResponseId", { externalRoot: true });
  };
  const grok = (nodes, responses, selected, metrics, measureOnly = false) => {
    metrics?.set({ files_supported: 0, files_ignored: 0 });
    const branch = grokBranch(nodes, selected);
    if (!Array.isArray(responses)) incomplete("Grok message bodies are missing.", "grok_message_bodies_missing");
    const mapping = new Map();
    const excludedContentTypes = new Set();
    for (const message of responses) {
      if (mapping.has(message?.responseId)) fail("Grok returned duplicate message bodies.", undefined, "invalid_branch", "duplicate_id");
      mapping.set(message?.responseId, message);
    }
    let hasText = false;
    const turns = branch.flatMap(node => {
      const message = mapping.get(node.responseId);
      if (!message && node.sender === "assistant" && nodes.inflightResponses.some(reply => reply?.responseId === node.responseId)) return [];
      if (!message || message.sender !== node.sender || message.parentResponseId !== node.parentResponseId) incomplete("A Grok message body is missing or mismatched.", "grok_message_body_mismatch");
      // An assistant's generation state is not a missing-history marker. Keep
      // its current own text, including a stopped reply, without polling it.
      if (message.sender === "assistant") { const { partial, ...metadata } = message; complete(metadata); }
      else complete(message);
      if (!["human", "assistant"].includes(message.sender) || message.isControl) return [];
      const fileMetadata = Array.isArray(message.fileAttachmentsMetadata) && message.fileAttachmentsMetadata.length
        ? message.fileAttachmentsMetadata : Array.isArray(message.fileAttachments) ? message.fileAttachments : [];
      for (const file of fileMetadata) metrics?.ignored(typeof file?.fileName === "string" && /\.pdf$/i.test(file.fileName) ? "pdf" : "other",
        typeof file?.fileName === "string" && /\.(png|jpe?g|gif|webp|svg)$/i.test(file.fileName));
      if ([message.fileAttachments, message.fileAttachmentsMetadata].some(files => Array.isArray(files) && files.length)) excludedContentTypes.add("uploads");
      if (Array.isArray(message.toolResponses) && message.toolResponses.length) excludedContentTypes.add("tools");
      if (message.sender === "assistant" && message.partial === true && message.message == null) return [];
      if (typeof message.message !== "string") fail("A Grok own-turn text field is missing.", undefined, "text_invalid");
      if (message.message.trim()) hasText = true;
      const parts = [message.message];
      if (message.sender === "human" && Array.isArray(message.fileAttachmentsMetadata)) {
        for (const file of message.fileAttachmentsMetadata) {
          if (typeof file?.fileName === "string" && file.fileName.trim()) parts.push(`Attachment: ${JSON.stringify(file.fileName)}`);
        }
      }
      return turn(message.sender === "human" ? "User" : "Assistant", parts);
    });
    return transcript("Grok", hasText ? turns : [], excludedContentTypes, metrics);
  };
  const deepseekBranch = (data, chat) => {
    if (data?.code !== 0 || data.data?.biz_code !== 0) incomplete("DeepSeek could not load the conversation.", "deepseek_conversation_unavailable");
    complete(data); complete(data.data);
    const history = data.data.biz_data;
    complete(history);
    complete(history?.pagination);
    complete(history?.chat_session);
    if (history?.chat_session?.id !== chat || history.cache_control !== "REPLACE") incomplete("DeepSeek returned a cache update instead of the full history.", "deepseek_snapshot_mismatch");
    return chain(history.chat_messages, history.chat_session.current_message_id, "message_id", "parent_id", { selectedOnly: true });
  };
  // DeepSeek accepts ordinary source/config/data uploads as well as .txt.
  // Keep binary/Office/PDF formats excluded; original UTF-8 and exact byte
  // counts are still verified by MAIN before any file text reaches the bridge.
  const textFile = file => file?.is_image === false && /\.(txt|md|markdown|csv|json|py|js|ts|tsx|jsx|java|kt|swift|c|h|cpp|hpp|cs|go|rs|rb|php|sh|bash|zsh|lua|r|scala|dart|html|htm|css|scss|vue|svelte|xml|yaml|yml|toml|tsv|sql|ipynb|log)$/i.test(file.file_name || "");
  // Keep descriptor discovery and serialization aligned for a single-file object.
  const fileList = value => Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  // A separate bounded suffix of the same snapshot, not a second capture.
  // Only complete authored request/reply text may be copied verbatim. Never
  // include native THINK/tool text or file bodies, nor jump over a newer turn.
  const deepseekRecentMessages = messages => {
    const recent = [];
    let chars = 2; // JSON array delimiters, before the source's final wrapper.
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (!["USER", "ASSISTANT"].includes(message.role)) continue;
      if (message.status !== "FINISHED" || message.has_pending_fragment === true || message.auto_continue === true
          || message.incomplete_message || message.fragments.some(fragment => fragment.type === "FILE")) break;
      const user = message.role === "USER";
      const parts = message.fragments.filter(fragment => fragment.type === (user ? "REQUEST" : "RESPONSE"))
        .map(fragment => fragment.content).filter(text => typeof text === "string" && text.trim());
      if (!parts.length || parts.reduce((length, text) => length + text.length + 2, -2) > 24000) break;
      const turn = { role: user ? "user" : "assistant", text: parts.join("\n\n") };
      const next = JSON.stringify(turn).length + (recent.length ? 1 : 0);
      if (chars + next > 24000) break;
      recent.push(turn);
      chars += next;
    }
    return recent.reverse();
  };
  const deepseek = (data, chat, files = {}, metrics, measureOnly = false, omitLargeFiles = false) => {
    const excludedContentTypes = new Set();
    const omittedFiles = new Map();
    const skippedFiles = new Map();
    const skipFile = file => {
      if (!measureOnly && typeof file.file_name === "string" && file.file_name.trim())
        skippedFiles.set(file.file_name, { name: file.file_name });
    };
    let hasText = false;
    const selected = deepseekBranch(data, chat);
    const turns = selected.flatMap(message => {
      if (!["USER", "ASSISTANT"].includes(message.role)) return [];
      complete(message);
      // WIP/pending/continuing describe future generation, not missing parents.
      // The fresh REPLACE snapshot already contains the text available now.
      if (!Array.isArray(message.fragments)) incomplete("DeepSeek turn fragments are missing.", "deepseek_fragments_missing");
      const parts = [];
      const fileIds = new Set(), labelledFiles = new Set();
      for (const fragment of message.fragments) {
        if ((message.role === "USER" && fragment.type === "REQUEST") || (message.role === "ASSISTANT" && ["RESPONSE", "THINK"].includes(fragment.type))) {
          if (fragment.content == null && message.role === "ASSISTANT"
            && (message.status === "WIP" || message.has_pending_fragment === true || message.auto_continue === true)) continue;
          complete(fragment);
          if (typeof fragment.content !== "string") fail("A DeepSeek own-turn text field is missing.", undefined, "text_invalid");
          parts.push(fragment.content);
          if (fragment.content.trim()) hasText = true;
        } else if (message.role === "USER" && fragment.type === "FILE") {
          for (const file of fileList(fragment.files)) {
            if (measureOnly && (!file || typeof file !== "object")) continue;
            if (typeof file?.file_name === "string" && file.file_name.trim() && !labelledFiles.has(file.id)) {
              parts.push(`Attachment: ${JSON.stringify(file.file_name)}`);
              labelledFiles.add(file.id);
            }
            if (!textFile(file)) { excludedContentTypes.add(file?.is_image === true ? "media" : "uploads"); continue; }
            if (!measureOnly) {
              try { complete(file); } catch { excludedContentTypes.add("uploads"); skipFile(file); continue; }
            }
            if (omitLargeFiles && !measureOnly && Number.isSafeInteger(file.file_size) && file.file_size > 4100000 && file.status === "SUCCESS") {
              if (!fileIds.has(file.id)) {
                fileIds.add(file.id);
                omittedFiles.set(file.id, { name: file.file_name, bytes: file.file_size });
                parts.push(`This original file (${file.file_size} bytes) is provided separately because it exceeds the 4.1 MB file limit. Its contents are not included here.`);
              }
              continue;
            }
            // Missing/invalid bodies are excluded, including downloads MAIN
            // skipped. A filename is context, not proof of readable file text.
            const text = Object.hasOwn(files, file.id) ? files[file.id] : null;
            if (file.status !== "SUCCESS" || typeof text !== "string" || new TextEncoder().encode(text).length !== file.file_size) {
              excludedContentTypes.add("uploads");
              skipFile(file);
              continue;
            }
            if (text.trim()) hasText = true;
            // Identity, not text equality, identifies a repeated attachment.
            // The same file may legitimately appear again in another turn.
            if (!fileIds.has(file.id)) {
              fileIds.add(file.id);
              // Exact byte count plus a named end marker separates file data from
              // the next file/request, even for empty files or delimiter-like text.
              parts.push(`File contents (${file.file_size} UTF-8 bytes):\n${text}\nEnd attachment: ${JSON.stringify(file.file_name)}`);
            }
          }
        } else {
          excludedContentTypes.add(fragment.type === "TOOL" ? "tools" : "other");
        }
      }
      return turn(message.role === "USER" ? "User" : "Assistant", parts);
    });
    // The explicit separate-original-file flow still carries its supplied file;
    // otherwise labels and empty wrappers alone cannot make a usable capture.
    const capture = transcript("DeepSeek", hasText || omittedFiles.size ? turns : [], excludedContentTypes, metrics);
    if (!measureOnly && capture.text.length > 1000000) {
      const recent = deepseekRecentMessages(selected);
      if (recent.length) capture.recentMessages = recent;
    }
    if (omittedFiles.size) capture.omittedFiles = [...omittedFiles.values()];
    if (skippedFiles.size) capture.skippedFiles = [...skippedFiles.values()];
    return capture;
  };
  // Presentation only: tolerate partial/unsupported history without turning it
  // into an accepted transcript or a size-limit decision. Never count tools.
  const roughSize = (platform, history, selected, chat) => {
    let messages = [];
    if (platform === "gemini") {
      const turns = history.flatMap(page => page.turns || []).filter(item => item?.[0]?.[0] === `c_${chat}`);
      return { messageTurnCount: turns.length * 2, estimatedCharacterCount: turns.reduce((n, item) => n
        + (typeof item?.[2]?.[0]?.[0] === "string" ? item[2][0][0].length : 0)
        + (typeof item?.[3]?.[0]?.[0]?.[1]?.[0] === "string" ? item[3][0][0][1][0].length : 0), 0) };
    }
    const items = platform === "grok" ? history?.responseNodes : history?.chat_messages;
    if (!Array.isArray(items)) return {};
    const idKey = platform === "grok" ? "responseId" : "message_id";
    const parentKey = platform === "grok" ? "parentResponseId" : "parent_id";
    const mapping = new Map(items.map(item => [item?.[idKey], item]));
    if (selected == null && platform === "grok") {
      const parents = new Set(items.map(item => item?.[parentKey]));
      const leaves = items.filter(item => !parents.has(item?.[idKey]));
      if (leaves.length === 1) selected = leaves[0][idKey];
    }
    const seen = new Set();
    while (selected != null && mapping.has(selected) && !seen.has(selected)) {
      seen.add(selected); const item = mapping.get(selected); messages.push(item); selected = item[parentKey];
    }
    messages = messages.filter(item => platform === "grok" ? ["human", "assistant"].includes(item.sender) : ["USER", "ASSISTANT"].includes(item.role));
    return { messageTurnCount: messages.length, estimatedCharacterCount: messages.reduce((sum, item) => sum
      + (typeof item.message === "string" ? item.message.length : 0)
      + (Array.isArray(item.fragments) ? item.fragments : []).reduce((n, part) => n
        + (["REQUEST", "RESPONSE", "THINK"].includes(part?.type) && typeof part.content === "string" ? part.content.length : 0), 0), 0) };
  };
  globalThis.__capNetworkJsonData = { roughSize, CaptureError, complete, geminiPage, gemini, grokBranch, grok, deepseekBranch, deepseek, textFile, fileList };
})();
