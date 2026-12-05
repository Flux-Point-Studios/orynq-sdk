// [name, file, from, to]: `from` must match exactly once in packages/conduct/src/<file>.
const cp = `    if (!this.counterparties.has(action.counterparty)) {
      return deny("COUNTERPARTY_NOT_ALLOWED");
    }
`;
const cap = `    const spent = this.spentInWindow(action.timestamp);
    if (spent + action.amount > cap.amount) {
      return deny("SPEND_CAP_EXCEEDED");
    }
`;
const clockDecision = 'const decision = enforcedAt >= this.policy.validityWindow.notAfter ? deny("MANDATE_EXPIRED") : this.evaluate(action);';
const syncLatch = '    } catch (cause) {\n      this.sinkError = new Error("event sink failed", { cause });\n      throw cause;\n    }\n    this.complete(prepared.head);';
const asyncLatch = '      return prepared.decision;\n    } catch (cause) {\n      this.sinkError = new Error("event sink failed", { cause });\n      throw cause;\n    } finally {';
const paymentSink = '    if (prepared.event.actionKind === "payment" && !sink) throw new Error("payment enforcement requires an event sink");\n';
const paymentSinkCheck = 'if (prepared.event.actionKind === "payment" && !sink)';
const headCheck = "if (!sameGuardLogHead(this.logHead, recorded.head)) {";
const syncAppend = "      const result: unknown = sink(prepared.event, prepared.previous);";
const asyncAppend = "      confirmHead(await sink(prepared.event, prepared.previous), prepared.head);";
const traceVisibility = "...fieldsOf(snapshotGuardEvent(event), context.visibility) };";

// Semantic mutants from the first review.
const review = [
  ["M1_counterparty_after_cap", "guard.ts", cp + cap, cap + cp],
  ["M2_asset_after_counterparty", "guard.ts", "if (action.asset !== cap.asset) {", "if (action.asset !== cap.asset && this.counterparties.has(action.counterparty)) {"],
  ["M3_egress_skips_validity", "guard.ts", "    const { validityWindow } = this.policy;", "    if (action.kind === \"egress\") return this.evaluateEgress(action);\n    const { validityWindow } = this.policy;"],
  ["M4_wrapping_u64_sum", "guard.ts", "if (spent + action.amount > cap.amount) {", "if (((spent + action.amount) & ((1n << 64n) - 1n)) > cap.amount) {"],
  ["M5_CTRL_denyall_after_membership", "guard.ts", "    if (this.policy.egressPolicy.mode === EGRESS_DENY_ALL) {\n      return deny(\"EGRESS_DENIED\");\n    }\n", ""],
  ["M6_CTRL_notafter_inclusive", "guard.ts", "if (action.timestamp >= validityWindow.notAfter)", "if (action.timestamp > validityWindow.notAfter)"],
  ["M7_CTRL_denied_accrues", "guard.ts", "if (decision.allowed && action.kind === \"payment\") {", "if (action.kind === \"payment\") {"],
  ["M8_trace_drops_actionDigest", "events.ts", "return { ...event, seq: event.seq.toString(),", "return { ...event, actionDigest: undefined, seq: event.seq.toString(),"],
  ["M9_trace_drops_mandateCommitment", "events.ts", "return { ...event, seq: event.seq.toString(),", "return { ...event, mandateCommitment: undefined, seq: event.seq.toString(),"],
  ["M10_digest_omits_counterparty", "actions.ts", "          [3n, action.counterparty],\n", ""],
  ["M11_digest_domain_changed", "actions.ts", "orynq:conduct:guard:action:v1|", "orynq:conduct:guard:action:v9|"],
  ["M12_CTRL_denial_typed_as_action", "guard.ts", "type: types.denial,\n          ...base,", "type: types.action as typeof types.denial,\n          ...base,"],
  ["M13_CTRL_no_action_copy", "guard.ts", "    action = { ...action };\n    validateAction(action);\n    if (typeof enforcedAt", "    validateAction(action);\n    if (typeof enforcedAt"],
  ["M14_CTRL_cap_exact_denied", "guard.ts", "if (spent + action.amount > cap.amount) {", "if (spent + action.amount >= cap.amount) {"],
  ["M15_digest_omits_timestamp", "actions.ts", "          [4n, action.timestamp],\n", ""],
  ["M16_egress_uses_counterparty_list", "guard.ts", "this.egressDestinations = new Set(egressList);", "this.egressDestinations = new Set([...egressList, ...counterparties]);"],
];

// The re-review's mutants of the first fix round, rebased onto the current code. N05 (clock notBefore check removed)
// has no target: an action time is never later than the guard clock, so evaluate's action-time check decides every
// case the clock check did and the redundant check was deleted. H16_evaluate_notBefore_removed covers that path.
// N07 duplicated N04 and N32 duplicated M13 once rebased; both were dropped.
const rereview = [
  ["N01_clock_backward_allowed", "guard.ts", "enforcedAt < this.lastEnforcedAt || ", ""],
  ["N02_window_check_removed", "guard.ts", "    if (this.windowIndex(action.timestamp) !== this.windowIndex(enforcedAt)) {\n      throw new Error(\"action timestamp must be in the guard clock's current window\");\n    }\n", ""],
  ["N03_action_time_backward_allowed", "guard.ts", "    if (action.timestamp < this.lastTimestamp) throw new Error(\"action timestamp must not move backward\");\n", ""],
  ["N04_clock_validity_removed", "guard.ts", clockDecision, "const decision = this.evaluate(action);"],
  ["N06_clock_notAfter_inclusive", "guard.ts", "enforcedAt >= this.policy.validityWindow.notAfter", "enforcedAt > this.policy.validityWindow.notAfter"],
  ["N08_clock_uint64_bound_removed", "guard.ts", " || enforcedAt >= 1n << 64n) {", ") {"],
  ["N09_replay_compare_removed", "guard.ts", "if (canonicalize(guardEventData(event)) !== canonicalize(guardEventData(prepared.event))) {", "if (false) {"],
  ["N10_replay_no_reserve", "guard.ts", "        this.reserve(prepared);\n      } catch (cause) {", "      } catch (cause) {"],
  ["N12_thenable_check_removed", "guard.ts", "if (result !== null && (typeof result === \"object\" || typeof result === \"function\") && \"then\" in result && typeof result.then === \"function\") {", "if (false) {"],
  ["N13_callable_thenable_missed", "guard.ts", "(typeof result === \"object\" || typeof result === \"function\")", "typeof result === \"object\""],
  ["N14_sync_sink_error_not_latched", "guard.ts", syncLatch, "    } catch (cause) {\n      throw cause;\n    }\n    this.complete(prepared.head);"],
  ["N15_async_sink_error_not_latched", "guard.ts", asyncLatch, "      return prepared.decision;\n    } catch (cause) {\n      throw cause;\n    } finally {"],
  ["N16_pending_not_set", "guard.ts", "    this.pending = true;\n", ""],
  ["N17_checkSink_ignores_error", "guard.ts", "if (this.sinkError) throw", "if (false) throw"],
  ["N18_checkSink_ignores_pending", "guard.ts", "if (this.pending) throw", "if (false) throw"],
  ["N19_enforceAsync_not_awaited", "guard.ts", asyncAppend, "      void sink(prepared.event, prepared.previous);"],
  ["N20_precheck_canonicalize_removed", "guard.ts", "    return { event, decision, previous: this.logHead, head: nextGuardLogHead(this.logHead, event) };", "    return { event, decision, previous: this.logHead, head: this.logHead };"],
  ["N21_reserve_after_sync_sink", "guard.ts", "    this.reserve(prepared);\n    if (!sink) {\n      this.complete(prepared.head);\n      return prepared.decision;\n    }\n    try {\n" + syncAppend, "    if (!sink) {\n      this.reserve(prepared);\n      this.complete(prepared.head);\n      return prepared.decision;\n    }\n    try {\n" + syncAppend + "\n      this.reserve(prepared);"],
  ["N22_lastEnforcedAt_not_tracked", "guard.ts", "    this.lastEnforcedAt = event.enforcedAt;\n", ""],
  ["N23_lastTimestamp_not_tracked", "guard.ts", "    this.lastTimestamp = event.timestamp;\n", ""],
  ["N24_action_not_frozen", "guard.ts", "      action: Object.freeze(action),", "      action,"],
  ["N25_event_not_frozen", "guard.ts", "const event: GuardEvent = Object.freeze(decision.allowed", "const event: GuardEvent = (decision.allowed"],
  ["N26_seq_not_incremented", "guard.ts", "    this.logHead = head;\n", ""],
  ["N27_default_clock_ms", "guard.ts", "(() => BigInt(Math.floor(Date.now() / 1000)))", "(() => BigInt(Date.now()))"],
  ["N28_async_sink_required_removed", "guard.ts", "    if (!sink) throw new Error(\"enforceAsync requires an event sink\");\n", ""],
  ["N29_counterparty_snapshot_removed", "guard.ts", "this.counterparties = new Set(counterparties);", "this.counterparties = new Set(counterpartyAllowlist);"],
  ["N30_egress_snapshot_removed", "guard.ts", "this.egressDestinations = new Set(egressList);", "this.egressDestinations = new Set(egressAllowlist);"],
  ["N31_policy_not_snapshotted", "guard.ts", "this.policy = decodeMandate(encodeMandate(mandate));", "this.policy = mandate; encodeMandate(mandate);"],
  ["N33_evaluate_action_copy_removed", "guard.ts", "    action = { ...action };\n    validateAction(action);\n    const { validityWindow }", "    validateAction(action);\n    const { validityWindow }"],
  ["N34_replay_snapshot_skipped", "guard.ts", "const event = snapshotGuardEvent(source);", "const event = source;"],
  ["E01_event_unknown_key_check_removed", "events.ts", "snapshotRecord(source, [], \"unknown guard event field\", [...GUARD_EVENT_KEYS, ...DENIAL_KEYS])", "Object.freeze({ ...source })"],
  ["E02_event_digest_check_removed", "events.ts", "\n    || event.actionDigest !== actionDigestOf(kind.version, event.action)) {", ") {"],
  ["E03_event_denial_rule_check_removed", "events.ts", "if (kind.denial && (typeof reason !== \"string\" || !Object.hasOwn(DENIAL_RULES, reason) || rule !== DENIAL_RULES[reason])) {", "if (false) {"],
  ["E04_event_type_check_removed", "events.ts", "Object.hasOwn(EVENT_TYPES, event.type) ? EVENT_TYPES[event.type] : undefined;", "Object.hasOwn(EVENT_TYPES, event.type) ? EVENT_TYPES[event.type] : EVENT_TYPES[\"orynq.conduct.guard.action.v1\"];"],
  ["E05_event_time_kind_binding_removed", "events.ts", "\n    || event.timestamp !== event.action.timestamp || event.actionKind !== event.action.kind", ""],
  ["E06_event_commitment_format_removed", "events.ts", "\n    || typeof event.mandateCommitment !== \"string\" || !/^[0-9a-f]{64}$/.test(event.mandateCommitment)", ""],
  ["E07_event_uint64_removed", "events.ts", "if ([event.seq, event.timestamp, event.enforcedAt].some(value => typeof value !== \"bigint\" || value < 0n || value >= 1n << 64n)", "if (false"],
  ["E08_trace_drops_enforcedAt", "events.ts", "enforcedAt: event.enforcedAt.toString(), action };", "enforcedAt: undefined, action };"],
  ["E09_event_action_copy_removed", "events.ts", "const event = { ...fields, action: { ...(fields.action as GuardAction) } } as GuardEvent;", "const event = { ...fields, action: fields.action as GuardAction } as GuardEvent;"],
  ["A01_action_unknown_key_removed", "actions.ts", "  if (Reflect.ownKeys(action).some((key) => typeof key !== \"string\" || !keys.includes(key))) {\n    throw new MandateError(\"SCHEMA_UNKNOWN_KEY\", \"unknown action key\");\n  }\n", ""],
  ["A03_zero_amount_allowed", "actions.ts", "  if (action.kind === \"payment\" && action.amount === 0n) {\n    throw new MandateError(\"SCHEMA_BAD_AMOUNT\", \"payment amount must be >= 1\");\n  }\n", ""],
  ["A04_asset_128_bound_removed", "actions.ts", "\n    || (action.kind === \"payment\" && Buffer.byteLength(action.asset, \"utf8\") > 128)) {", ") {"],
  ["A05_identifier_byte_bound_removed", "actions.ts", " || Buffer.byteLength(value, \"utf8\") > 256)", ")"],
  ["A07_digest_copy_removed", "actions.ts", "export function actionDigest(action: GuardAction): Uint8Array {\n  action = { ...action };\n", "export function actionDigest(action: GuardAction): Uint8Array {\n"],
  ["C01_committee_utf16_bound", "codec.ts", "Buffer.byteLength(d.committeeId, \"utf8\") > 128", "d.committeeId.length > 128"],
  ["C02_member_byte_bound_removed", "allowlist.ts", " || Buffer.byteLength(member, \"utf8\") > 256)", ")"],
  ["C03_allowlist_snapshot_removed", "allowlist.ts", "  members = Array.from(members);\n  if (members.length === 0) return new Uint8Array(ZERO_ROOT_32);\n  return rootOver(members.map(allowlistLeaf));", "  if (members.length === 0) return new Uint8Array(ZERO_ROOT_32);\n  return rootOver(members.map(allowlistLeaf));"],
  ["C04_mandate_snapshot_removed", "codec.ts", "  m = {\n    ...fields,", "  const _snapshot = {\n    ...fields,"],
  ["C05_decode_copy_removed", "codec.ts", "return cborMapToMandate(cborDecode(Uint8Array.from(bytes)));", "return cborMapToMandate(cborDecode(bytes));"],
  ["C06_commitment_copy_removed", "commitment.ts", "    body = Uint8Array.from(mandate);\n", "    body = mandate;\n"],
  ["P01_compiler_member_snapshot_removed", "predicate.ts", "const counterparties = new Set(counterpartyAllowlist);", "const counterparties = new Set(allowlists.counterpartyAllowlist);"],
  ["P02_compiler_mandate_snapshot_removed", "predicate.ts", "  mandate = decodeMandate(encodeMandate(mandate));\n", "  encodeMandate(mandate);\n"],
  ["P03_buildArgs_copy_removed", "predicate.ts", "      action = { ...action };\n      validateAction(action);", "      validateAction(action);"],
  ["V01_rule_text_changed", "verdict.ts", "\"payment exceeds the remaining window spend cap\"", "\"payment exceeds cap\""],
];

// Accounting state, the sink contract, the log head and the trace sink.
const accounting = [
  ["H01_history_defaults_to_fresh", "guard.ts", "  if (history === \"fresh\") return", "  if (history === \"fresh\" || history === undefined) return"],
  ["H02_history_shape_unchecked", "guard.ts", "  if (!Array.isArray(events)) throw new GuardConfigError(message);\n", ""],
  ["H03_payment_sink_not_required", "guard.ts", paymentSink, ""],
  ["H04_payment_sink_checked_after_reserve", "guard.ts", paymentSink + "    this.reserve(prepared);\n", "    this.reserve(prepared);\n" + paymentSink],
  ["H05_log_position_unchecked", "log.ts", "  if (snapshot.seq !== current.count) {", "  if (false) {"],
  ["H06_memory_log_head_not_advanced", "log.ts", "    this.head = nextGuardLogHead(this.head, snapshot);", "    nextGuardLogHead(this.head, snapshot);"],
  ["H07_memory_log_stores_caller_object", "log.ts", "    this.events.push(snapshot);", "    this.events.push(event);"],
  ["H08_memory_log_history_shares_array", "log.ts", "return { events: [...this.events], head: this.head };", "return { events: this.events, head: this.head };"],
  ["H09_restore_head_check_removed", "guard.ts", headCheck, "if (false) {"],
  ["H10_restore_head_count_unchecked", "guard.ts", headCheck, "if (this.logHead.hash !== recorded.head.hash) {"],
  ["H11_restore_head_hash_unchecked", "guard.ts", headCheck, "if (this.logHead.count !== recorded.head.count) {"],
  ["H12_head_shape_unchecked", "log.ts", "  if (typeof count !== \"bigint\" || count < 0n || count > 1n << 64n || typeof hash !== \"string\" || !/^[0-9a-f]{64}$/.test(hash)) {", "  if (false) {"],
  ["H13_head_chain_unlinked", "log.ts", "    .update(Buffer.from(current.hash, \"hex\"))\n", ""],
  ["H14_head_domain_dropped", "log.ts", "    .update(GUARD_LOG_DOMAIN)\n", ""],
  ["H15_future_action_time_allowed", "guard.ts", "    if (action.timestamp > enforcedAt) throw new Error(\"action timestamp must not be later than the guard clock\");\n", ""],
  ["H16_evaluate_notBefore_removed", "guard.ts", "    if (action.timestamp < validityWindow.notBefore) return deny(\"MANDATE_NOT_YET_VALID\");\n", ""],
  ["H17_denial_reason_type_unchecked", "events.ts", "typeof reason !== \"string\" || ", ""],
  ["H18_trace_sink_detached", "events.ts", "return addEvent(run, spanId, fieldsOf(event, visibility));", "return (void addEvent(run, spanId, fieldsOf(event, visibility)), Promise.resolve(undefined as never));"],
  ["H19_trace_sink_ignores_visibility", "events.ts", "return addEvent(run, spanId, fieldsOf(event, visibility));", "return addEvent(run, spanId, fieldsOf(event, \"private\"));"],
  ["H20_spend_window_never_resets", "guard.ts", "      if (window !== this.spendWindow) {\n        this.spendWindow = window;\n        this.windowSpent = 0n;\n      }\n", ""],
  ["H21_spend_reported_for_every_window", "guard.ts", "return this.windowIndex(timestamp) === this.spendWindow ? this.windowSpent : 0n;", "return this.windowSpent;"],
  ["H22_snapshot_not_frozen", "events.ts", "  Object.freeze(event.action);\n  return Object.freeze(event);", "  return event;"],
];

// The appended-head contract and the compare-and-swap append.
const appendContract = [
  ["H23_sync_head_unconfirmed", "guard.ts", "      confirmHead(result, prepared.head);\n", ""],
  ["H24_async_head_unconfirmed", "guard.ts", asyncAppend, "      await sink(prepared.event, prepared.previous);"],
  ["H25_head_compare_count_only", "log.ts", "a.count === b.count && a.hash === b.hash", "a.count === b.count"],
  ["H26_head_compare_hash_only", "log.ts", "a.count === b.count && a.hash === b.hash", "a.hash === b.hash"],
  ["H27_missing_head_accepted", "guard.ts", "function confirmHead(returned: unknown, expected: GuardLogHead): void {\n", "function confirmHead(returned: unknown, expected: GuardLogHead): void {\n  if (returned === undefined) return;\n"],
  ["H28_memory_log_without_cas", "log.ts", "    if (!sameGuardLogHead(expected, this.head)) {", "    if (false) {"],
  ["H29_sync_append_expects_new_head", "guard.ts", syncAppend, "      const result: unknown = sink(prepared.event, prepared.head);"],
  ["H30_async_append_expects_new_head", "guard.ts", asyncAppend, "      confirmHead(await sink(prepared.event, prepared.head), prepared.head);"],
  ["H31_memory_log_returns_previous_head", "log.ts", "    this.events.push(snapshot);\n    return this.head;", "    this.events.push(snapshot);\n    return expected;"],
  ["H32_replay_error_drops_cause", "guard.ts", '`invalid recorded guard event: ${cause instanceof Error ? cause.message : "validation failed"}`, { cause });', '`invalid recorded guard event: ${cause instanceof Error ? cause.message : "validation failed"}`);'],
  ["H33_head_shape_accepts_non_object", "log.ts", "  if (typeof source !== \"object\" || source === null) throw new Error(shape);\n", ""],
  ["H34_egress_without_sink_calls_sink", "guard.ts", "    if (!sink) {\n      this.complete(prepared.head);\n      return prepared.decision;\n    }\n", ""],
  ["H35_head_mismatch_tolerated", "guard.ts", "  if (!sameGuardLogHead(head, expected)) {", "  if (false) {"],
];

// Outputs the second skeptic review found unpinned (their K numbering), now asserted.
const skeptic = [
  ["K02_trace_sink_ignores_spanId", "events.ts", "return addEvent(run, spanId, fieldsOf(event, visibility));", "return addEvent(run, run.spans[0]!.id, fieldsOf(event, visibility));"],
  ["K03_config_error_drops_cause", "guard.ts", "    throw new GuardConfigError(message, { cause });", "    throw new GuardConfigError(message);"],
  ["K05_head_count_bound_exclusive", "log.ts", "count > 1n << 64n", "count >= 1n << 64n"],
  ["K06_denied_payment_without_sink_enforced", "guard.ts", paymentSinkCheck, 'if (prepared.decision.allowed && prepared.event.actionKind === "payment" && !sink)'],
  ["K07_toProcessTraceEvent_ignores_visibility", "events.ts", traceVisibility, '...fieldsOf(snapshotGuardEvent(event), "private") };'],
  ["K11_egress_without_sink_refused", "guard.ts", paymentSinkCheck, "if (!sink)"],
  ["K14_toProcessTraceEvent_forces_public", "events.ts", traceVisibility, '...fieldsOf(snapshotGuardEvent(event), "public") };'],
];

// guard.head reports confirmed heads only; confirmation covers every event kind and decision.
const confirmedHead = [
  ["H36_head_reports_reserved", "guard.ts", "    return this.confirmedHead;", "    return this.logHead;"],
  ["H37_confirmed_head_can_move_back", "guard.ts", "    if (head.count > this.confirmedHead.count) this.confirmedHead = head;", "    this.confirmedHead = head;"],
  ["H38_sinkless_completion_unrecorded", "guard.ts", "    if (!sink) {\n      this.complete(prepared.head);\n      return prepared.decision;", "    if (!sink) {\n      return prepared.decision;"],
  ["H39_sync_confirmation_unrecorded", "guard.ts", "    this.complete(prepared.head);\n    return prepared.decision;\n  }", "    return prepared.decision;\n  }"],
  ["H40_async_confirmation_unrecorded", "guard.ts", "      this.complete(prepared.head);\n      return prepared.decision;\n    } catch", "      return prepared.decision;\n    } catch"],
  ["H41_restored_head_unconfirmed", "guard.ts", "    this.confirmedHead = this.logHead;\n", ""],
  ["K18_confirm_payments_only_sync", "guard.ts", "      confirmHead(result, prepared.head);\n", '      if (prepared.event.actionKind === "payment") confirmHead(result, prepared.head);\n'],
  ["K19_confirm_allowed_only_async", "guard.ts", asyncAppend, "      const returned = await sink(prepared.event, prepared.previous);\n      if (prepared.decision.allowed) confirmHead(returned, prepared.head);"],
];

// Checkpoint signing points must be canonical encodings of prime-order points, and a mandate's chain lies on the one
// network its trust epoch pins. Relaxing noble's strict decoding (zip215: true, or fromHex(bytes, true)) is equivalent and
// not listed: every non-canonical encoding names a small-order or mixed-order point, which the order checks refuse.
const endorsementControls = [
  ["S01_torsion_component_accepted", "checkpoint.ts", "if (point.isSmallOrder() || !point.isTorsionFree())", "if (point.isSmallOrder())"],
  ["S02_small_order_accepted", "checkpoint.ts", "if (point.isSmallOrder() || !point.isTorsionFree())", "if (!point.isTorsionFree())"],
  ["S03_signature_R_unchecked", "checkpoint.ts", "    requirePrimeOrderPoint(bytes.subarray(0, 32));\n", ""],
  ["S04_roster_keys_unchecked", "checkpoint.ts", "  for (const key of publicKeys) requirePrimeOrderPoint(hex(key, 32));", "  for (const key of publicKeys) hex(key, 32);"],
  ["S05_operator_key_unchecked", "checkpoint.ts", "    requirePrimeOrderPoint(hex(operatorPublicKey, 32));", "    hex(operatorPublicKey, 32);"],
  ["S06_authorizing_key_unchecked", "checkpoint.ts", "  requirePrimeOrderPoint(hexToBytes(publicKey));\n", ""],
  ["S07_undecodable_point_untyped", "checkpoint.ts", 'if (error instanceof Error) throw new TypeError("Invalid checkpoint signing point", { cause: error });', "if (error instanceof Error) throw error;"],
  ["S08_follows_across_networks", "checkpoint.ts", "checkpoint.network === predecessor.network && ", ""],
  ["S09_chain_network_unpinned", "checkpoint.ts", " || genesis.checkpoint.network !== epoch.network", ""],
  ["S10_link_network_unpinned", "checkpoint.ts", " || checkpoint.network !== current.network", ""],
  ["S11_epoch_network_unchecked", "checkpoint.ts", "      network: identifier(epoch.network),", "      network: epoch.network,"],
];

// orynq.conduct.guard.v2: the fixed-width decimals, the domain-separated identifier digests, the type-to-encoding
// binding, the v2 action digest, the opt-in encoding and the one dedicated trace per mandate run.
const guardV2 = [
  ["W01_v2_decimal_width_19", "events.ts", "const DECIMAL_WIDTH = 20;", "const DECIMAL_WIDTH = 19;"],
  ["W02_v2_decimal_width_21", "events.ts", "const DECIMAL_WIDTH = 20;", "const DECIMAL_WIDTH = 21;"],
  ["W03_v2_asset_digest_undomained", "actions.ts", ".update(ASSET_DIGEST_DOMAIN).update(cborEncode(asset))", ".update(cborEncode(asset))"],
  ["W04_v2_party_digest_undomained", "events.ts", "const leafHex = (member: string) => bytesToHex(allowlistLeaf(member));", "const leafHex = (member: string) => process.getBuiltinModule(\"node:crypto\").createHash(\"sha256\").update(member).digest(\"hex\");"],
  ["W05_v2_type_on_v1_bytes", "events.ts", "  if (guardEventVersion(event) === 2) return guardEventDataV2(event);\n", ""],
  ["W06_v2_type_accepts_v1_digest", "events.ts", "event.actionDigest !== actionDigestOf(kind.version, event.action)", "![actionDigestHex(event.action), actionDigestV2Hex(event.action)].includes(event.actionDigest)"],
  ["W07_v2_action_digest_drops_timestamp", "actions.ts", "allowlistLeaf(action.counterparty), u64le(action.timestamp)]", "allowlistLeaf(action.counterparty), u64le(0n)]"],
  ["W08_v2_action_digest_domain_unpadded", "actions.ts", "  const domain = new Uint8Array(32);\n  domain.set(new TextEncoder().encode(ACTION_DIGEST_V2_DOMAIN));\n", "  const domain = new TextEncoder().encode(ACTION_DIGEST_V2_DOMAIN);\n"],
  ["W09_default_encoding_v2", "guard.ts", "history, eventVersion = 1 } = config;", "history, eventVersion = 2 } = config;"],
  ["W10_encoding_unchecked", "guard.ts", "    if (eventVersion !== 1 && eventVersion !== 2) throw new GuardConfigError(\"eventVersion must be 1 or 2\");\n", ""],
  ["W11_dedicated_trace_unchecked", "events.ts", "      previous = dedicatedPredecessor(run, event);\n", "      previous = run.events.at(-1);\n"],
  ["W12_dedicated_trace_any_mandate", "events.ts", "recorded.mandateCommitment !== event.mandateCommitment || ", ""],
  ["W13_dedicated_trace_any_predecessor", "events.ts", "  if (recorded === undefined || recorded.mandateCommitment", "  if (recorded === undefined) return last;\n  if (recorded.mandateCommitment"],
];

// The review of guard event v2: one snapshot per call, the dedicated trace checked before the append against the
// recorded predecessor and the guard sequence, and the v2 denial shape.
const guardV2Review = [
  ["X01_dedicated_trace_sequence_unchecked", "events.ts", " || recorded.seq + 1n !== event.seq", ""],
  ["X02_dedicated_trace_postcheck_removed", "events.ts", "      if (at < 0 || run.events[at - 1] !== previous) throw new Error(DEDICATED_TRACE);\n", ""],
  ["X03_dedicated_trace_records_raced_event", "events.ts", "      if (at < 0 || run.events[at - 1] !== previous) throw new Error(DEDICATED_TRACE);\n      recordedV2Events.set(traced, { mandateCommitment: event.mandateCommitment, seq: event.seq });", "      recordedV2Events.set(traced, { mandateCommitment: event.mandateCommitment, seq: event.seq });\n      if (at < 0 || run.events[at - 1] !== previous) throw new Error(DEDICATED_TRACE);"],
  ["X04_sink_reads_type_twice", "events.ts", "    if (guardEventVersion(event) !== 2) return", "    if (guardEventVersion(snapshotGuardEvent(source)) !== 2) return"],
  ["X05_trace_event_reads_type_twice", "events.ts", traceVisibility, "...fieldsOf(snapshotGuardEvent(event), context.visibility), data: guardEventData(event) };"],
  ["X06_v2_denial_rule_unchecked", "events.ts", "if (kind.denial && (typeof reason", "if (kind.denial && kind.version === 1 && (typeof reason"],
  ["X07_v2_action_may_carry_denial_keys", "events.ts", "if (!kind.denial && DENIAL_KEYS", "if (!kind.denial && kind.version === 1 && DENIAL_KEYS"],
  ["N10_postcheck_skipped_on_empty", "events.ts", "      if (at < 0 || run.events[at - 1] !== previous) throw new Error(DEDICATED_TRACE);", "      if (previous !== undefined && (at < 0 || run.events[at - 1] !== previous)) throw new Error(DEDICATED_TRACE);"],
  ["N13a_precheck_rereads_source", "events.ts", "      previous = dedicatedPredecessor(run, event);", "      previous = dedicatedPredecessor(run, source);"],
  ["N13b_record_rereads_source", "events.ts", "recordedV2Events.set(traced, { mandateCommitment: event.mandateCommitment, seq: event.seq });", "recordedV2Events.set(traced, { mandateCommitment: source.mandateCommitment, seq: source.seq });"],
  ["N17_v2_data_resnapshots_source", "events.ts", "    return addEvent(run, spanId, fieldsOf(event, visibility)).then(traced => {", "    return addEvent(run, spanId, fieldsOf(snapshotGuardEvent(source), visibility)).then(traced => {"],
  ["N18_empty_trace_refused", "events.ts", "  if (last === undefined) return undefined;", "  if (last === undefined) throw new Error(DEDICATED_TRACE);"],
];

// Mandate v2: the v2 commitment covers the v2 roots, and a v2 mandate's roots are those of the lists its v1 roots commit.
const mandateV2 = [
  ["MV01_v2_commitment_omits_roots", "mandate-v2.ts", "body, counterparty, egress)).digest()", "body)).digest()"],
  ["MV02_v2_issue_skips_counterparty_list", "mandate-v2.ts", "  if (!equalBytes(buildAllowlistRoot(counterparties), v1.counterpartyAllowlistRoot)) throw badRoot(\"the counterparty list does not hash to the mandate's counterparty root\");\n", ""],
  ["MV03_v2_list_check_skipped", "mandate-v2.ts", "if (!equalBytes(expected.counterparty, counterparty) || !equalBytes(expected.egress, egress))", "if (false)"],
  ["MV04_v2_zero_root_unpaired", "mandate-v2.ts", "  if (isZero(counterparty) !== isZero(v1.counterpartyAllowlistRoot)) throw badRoot(\"the counterparty v2 root must be zero exactly when the v1 root is\");\n", ""],
  ["MV05_v2_tree_unwrapped", "allowlist.ts", "members.map(member => allowlistLeafV2(allowlistLeaf(member)))", "members.map(allowlistLeaf)"],
];

// The two trace pins of #279: a non-custom event before a v2 event, and a re-read of the caller's event through a
// property descriptor or an `in` test.
const tracePins = [
  ["T01_dedicated_trace_skips_non_custom", "events.ts", "  const last = run.events.at(-1);\n", "  const last = run.events.filter(traced => traced.kind === \"custom\").at(-1);\n"],
  ["T02_snapshot_rereads_source_descriptor", "events.ts", "DENIAL_KEYS.some(key => Object.hasOwn(event, key))", "DENIAL_KEYS.some(key => Object.hasOwn(source, key))"],
  ["T03_snapshot_rereads_source_has", "events.ts", "DENIAL_KEYS.some(key => Object.hasOwn(event, key))", "DENIAL_KEYS.some(key => key in source)"],
];

// Mandate v2 K2: the v2 asset digest and the v2 roots, read from the mandate.
const atomsV2 = [
  ["MV06_k2_v1_asset_tag", "mandate-v2.ts", "hexToBytes(assetDigestHex(spendCap.asset))", "new Uint8Array(createHash(\"sha256\").update(spendCap.asset).digest())"],
  ["MV07_k2_v1_roots", "mandate-v2.ts", "Uint8Array.of(Number(egressPolicy.mode)), counterparty, egress,", "Uint8Array.of(Number(egressPolicy.mode)), v1.counterpartyAllowlistRoot, v1.egressPolicy.allowlistRoot,"],
];

// Checkpoint v2: its own domains, its own generation in the chain, and a new trace only with the log and the state carried.
const checkpointV2 = [
  ["CV01_v2_restart_drops_state", "checkpoint.ts", " && start.nextGuardSequence === end.nextGuardSequence && start.state === end.state", " && start.nextGuardSequence === end.nextGuardSequence"],
  ["CV02_v2_restart_drops_sequence", "checkpoint.ts", " && start.nextGuardSequence === end.nextGuardSequence && start.state === end.state", " && start.state === end.state"],
  ["CV03_v2_digest_under_v1_domain", "checkpoint.ts", "digest: \"orynq:conduct:checkpoint:v2\" }", "digest: DOMAIN }"],
  ["CV04_v2_body_under_v1_domain", "checkpoint.ts", "body: \"orynq:conduct:checkpoint-body:v2\",", "body: BODY_DOMAIN,"],
  ["CV06_v2_genesis_any_sequence", "checkpoint.ts", "genesis: start => newTrace(start) && start.nextGuardSequence === 0n,", "genesis: start => newTrace(start),"],
  ["CV07_v2_new_trace_keeps_floor", "checkpoint.ts", "start.traceRoot === CONDUCT_GENESIS_CURSOR.traceRoot && start.nextTraceSequence === 0n", "start.traceRoot === CONDUCT_GENESIS_CURSOR.traceRoot"],
];

export const mutants = [...review, ...rereview, ...accounting, ...appendContract, ...skeptic, ...confirmedHead, ...endorsementControls, ...guardV2, ...guardV2Review, ...mandateV2, ...tracePins, ...atomsV2, ...checkpointV2];
