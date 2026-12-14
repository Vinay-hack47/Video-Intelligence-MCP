import { formatTimestamp } from '../engine/ffmpeg.js';
import type { DeduplicatedCandidate } from '../engine/deduplication.js';
import type {
  FrameSelectionReason,
  OcrObservation,
  StoredFrameRecord,
  TimelineEvent,
  TimelineEventType,
  TranscriptSegment,
} from '../types/analysis.js';

export interface ScoredCandidate {
  entry: DeduplicatedCandidate;
  importanceScore: number;
  ocrObservation?: OcrObservation;
}

const BASE_REASON_SCORE: Record<FrameSelectionReason, number> = {
  anchor_start: 1000,
  anchor_end: 999,
  localized_ui_change: 92,
  scene_change: 90,
  ocr_text_change: 86,
  transition_before: 76,
  transition_after: 76,
  anchor_interval: 45,
};

/**
 * Score deduplicated candidates and reinforce pre/post context frames around
 * significant events and OCR error indicators so debugging context survives budgets.
 */
export function scoreCandidates(
  deduped: readonly DeduplicatedCandidate[],
  ocrByCandidateIndex: ReadonlyMap<number, OcrObservation>,
): ScoredCandidate[] {
  const scored: ScoredCandidate[] = deduped.map((entry) => {
    const primaryReason = entry.candidate.reason;
    const isTransitionContext =
      primaryReason === 'transition_before' || primaryReason === 'transition_after';
    // Prevent transition_before/after from inheriting localized_ui_change boost just from differing vs prior cluster.
    const base = isTransitionContext
      ? BASE_REASON_SCORE[primaryReason]
      : Math.max(...entry.reasons.map((r) => BASE_REASON_SCORE[r]));
    const sceneBonus = Math.min(20, (entry.candidate.scene_score ?? 0) * 30);
    const blockBonus = Math.min(18, (entry.diffFromPrevious?.max_block_mae ?? 0) * 0.4);
    const dhashBonus = Math.min(12, (entry.diffFromPrevious?.dhash_distance_from_prev ?? 0) * 0.8);

    const ocrObs = ocrByCandidateIndex.get(entry.candidate.index);
    const ocrErrorBonus = ocrObs && ocrObs.error_indicators.length > 0 ? 120 : 0;
    const coverageBoost = entry.temporalCoverage ? 50 : 0;

    return {
      entry,
      importanceScore:
        Math.round((base + sceneBonus + blockBonus + dhashBonus + ocrErrorBonus + coverageBoost) * 100) /
        100,
      ...(ocrObs ? { ocrObservation: ocrObs } : {}),
    };
  });

  // Reinforce surrounding frames (within 1.5s before/after) of key transitions or error frames.
  for (let i = 0; i < scored.length; i++) {
    const curr = scored[i]!;
    const isCriticalEvent =
      curr.entry.reasons.includes('scene_change') ||
      curr.entry.reasons.includes('localized_ui_change') ||
      (curr.ocrObservation?.error_indicators.length ?? 0) > 0;

    if (!isCriticalEvent) continue;

    const prev = scored[i - 1];
    if (prev && curr.entry.candidate.timestamp_sec - prev.entry.candidate.timestamp_sec <= 1.5) {
      prev.importanceScore = Math.max(prev.importanceScore, 84);
    }

    const next = scored[i + 1];
    if (next && next.entry.candidate.timestamp_sec - curr.entry.candidate.timestamp_sec <= 1.5) {
      next.importanceScore = Math.max(next.importanceScore, 84);
    }
  }

  return scored;
}

function classifyEventType(frame: StoredFrameRecord): {
  eventType: TimelineEventType;
  source: TimelineEvent['observation_source'];
} {
  if (frame.selection_reasons.includes('anchor_start')) {
    return { eventType: 'video_start', source: 'temporal_anchor' };
  }
  if (frame.selection_reasons.includes('anchor_end')) {
    return { eventType: 'video_end', source: 'temporal_anchor' };
  }
  if (frame.selection_reasons.includes('scene_change')) {
    return { eventType: 'scene_transition', source: 'ffmpeg_scene' };
  }
  if (frame.selection_reasons.includes('localized_ui_change')) {
    return { eventType: 'localized_ui_change', source: 'cv_metric' };
  }
  if (frame.selection_reasons.includes('ocr_text_change')) {
    return { eventType: 'text_change', source: 'ocr' };
  }
  return { eventType: 'steady_anchor', source: 'temporal_anchor' };
}

function buildObservedSummary(frame: StoredFrameRecord, eventType: TimelineEventType): string {
  const diff = frame.diff_from_previous;
  const parts: string[] = [];

  if (eventType === 'video_start') {
    parts.push(`Initial frame captured at ${frame.timestamp_formatted}.`);
  } else if (eventType === 'video_end') {
    parts.push(`Final frame captured at ${frame.timestamp_formatted}.`);
  } else if (eventType === 'scene_transition') {
    parts.push(`Visual transition observed at ${frame.timestamp_formatted}.`);
  } else if (eventType === 'localized_ui_change') {
    parts.push(`Localized pixel-region change observed at ${frame.timestamp_formatted}.`);
  } else if (eventType === 'text_change') {
    parts.push(`On-screen OCR text change observed at ${frame.timestamp_formatted}.`);
  } else if (frame.selection_reasons.includes('transition_before')) {
    parts.push(`Pre-transition context frame captured at ${frame.timestamp_formatted}.`);
  } else if (frame.selection_reasons.includes('transition_after')) {
    parts.push(`Post-transition settled frame captured at ${frame.timestamp_formatted}.`);
  } else {
    parts.push(`Temporal anchor frame captured at ${frame.timestamp_formatted}.`);
  }

  if (diff) {
    parts.push(
      `Measured diff vs previous retained frame: dHash distance=${diff.dhash_distance_from_prev}, global MAE=${diff.global_mae}, max block MAE=${diff.max_block_mae}, changed pixels=${(diff.changed_pixel_ratio * 100).toFixed(2)}%.`,
    );
  }

  return parts.join(' ');
}

function buildInferredContext(
  frame: StoredFrameRecord,
  eventType: TimelineEventType,
  ocrObs?: OcrObservation,
): string | undefined {
  if (ocrObs && ocrObs.error_indicators.length > 0) {
    return `Inferred from OCR keyword matches (${ocrObs.error_indicators.join(', ')}): possible error or warning message visible; inspect frame ${frame.frame_id} to verify.`;
  }
  if (eventType === 'localized_ui_change') {
    return 'Inferred from localized block-diff spike: possible modal, popup, tooltip, or form-field update.';
  }
  if (eventType === 'scene_transition') {
    return 'Inferred from full-frame transition metrics: possible view/screen navigation or cut.';
  }
  return undefined;
}

/**
 * Construct a grounded chronological timeline linking frames, scenes, OCR observations,
 * and optional timestamped transcript segments.
 */
export function buildTimeline(options: {
  frames: StoredFrameRecord[];
  ocrObservations: readonly OcrObservation[];
  transcriptSegments: readonly TranscriptSegment[];
  maxTimelineEvents: number;
}): {
  events: TimelineEvent[];
  sceneCount: number;
  truncatedByBudget: boolean;
} {
  const ocrByFrameId = new Map<string, OcrObservation>();
  for (const obs of options.ocrObservations) {
    ocrByFrameId.set(obs.frame_id, obs);
  }

  const events: TimelineEvent[] = [];
  let sceneIndex = 1;

  for (let i = 0; i < options.frames.length; i++) {
    const frame = options.frames[i]!;
    const { eventType, source } = classifyEventType(frame);

    if (
      i > 0 &&
      (eventType === 'scene_transition' ||
        (frame.diff_from_previous?.dhash_distance_from_prev ?? 0) >= 10)
    ) {
      sceneIndex++;
    }

    const sceneId = `scene_${String(sceneIndex).padStart(3, '0')}`;
    const eventId = `evt_${String(events.length + 1).padStart(4, '0')}`;
    frame.scene_id = sceneId;
    frame.event_id = eventId;

    const ocrObs = ocrByFrameId.get(frame.frame_id);
    const matchingTranscriptIds = options.transcriptSegments
      .filter(
        (seg) =>
          frame.timestamp_sec >= seg.start_sec - 1.0 &&
          frame.timestamp_sec <= seg.end_sec + 1.0,
      )
      .map((seg) => seg.segment_id);

    const inferred = buildInferredContext(frame, eventType, ocrObs);
    const diff = frame.diff_from_previous;

    events.push({
      event_id: eventId,
      scene_id: sceneId,
      timestamp_sec: frame.timestamp_sec,
      timestamp_formatted: frame.timestamp_formatted,
      event_type: eventType,
      observation_source: source,
      observed_summary: buildObservedSummary(frame, eventType),
      ...(inferred ? { inferred_context: inferred } : {}),
      frame_ids: [frame.frame_id],
      ...(ocrObs
        ? {
            ocr_excerpt:
              ocrObs.text.length > 240 ? `${ocrObs.text.slice(0, 237)}...` : ocrObs.text,
          }
        : {}),
      ...(matchingTranscriptIds.length > 0
        ? { transcript_segment_ids: matchingTranscriptIds }
        : {}),
      ...(diff
        ? {
            metrics: {
              dhash_distance: diff.dhash_distance_from_prev,
              max_block_mae: diff.max_block_mae,
              changed_pixel_ratio: diff.changed_pixel_ratio,
            },
          }
        : {}),
    });
  }

  // Add standalone speech events for transcript spans far from visual frames if budget permits.
  for (const seg of options.transcriptSegments) {
    const coveredByVisual = events.some(
      (evt) => evt.transcript_segment_ids?.includes(seg.segment_id),
    );
    if (coveredByVisual) continue;

    events.push({
      event_id: `evt_speech_${seg.segment_id}`,
      scene_id: `scene_${String(Math.max(1, sceneIndex)).padStart(3, '0')}`,
      timestamp_sec: seg.start_sec,
      timestamp_formatted: formatTimestamp(seg.start_sec),
      end_timestamp_sec: seg.end_sec,
      event_type: 'speech_segment',
      observation_source: 'transcript',
      observed_summary: `Speech segment transcribed (${seg.start_formatted} - ${seg.end_formatted}): "${seg.text.length > 180 ? `${seg.text.slice(0, 177)}...` : seg.text}"`,
      frame_ids: [],
      transcript_segment_ids: [seg.segment_id],
    });
  }

  events.sort((a, b) => a.timestamp_sec - b.timestamp_sec);

  let truncatedByBudget = false;
  let boundedEvents = events;
  if (events.length > options.maxTimelineEvents) {
    truncatedByBudget = true;
    // Preserve visual/error events over standalone speech anchors when trimming.
    const prioritized = [...events].sort((a, b) => {
      const aHasFrames = a.frame_ids.length > 0 ? 1 : 0;
      const bHasFrames = b.frame_ids.length > 0 ? 1 : 0;
      if (aHasFrames !== bHasFrames) return bHasFrames - aHasFrames;
      return a.timestamp_sec - b.timestamp_sec;
    });
    boundedEvents = prioritized
      .slice(0, options.maxTimelineEvents)
      .sort((a, b) => a.timestamp_sec - b.timestamp_sec);
  }

  return {
    events: boundedEvents,
    sceneCount: sceneIndex,
    truncatedByBudget,
  };
}
