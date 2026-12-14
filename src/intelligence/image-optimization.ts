import { promises as fs } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { computeDHashFromGray9x8, hammingDistance } from '../engine/deduplication.js';
import type { ComparisonRegion, FrameComparisonResult, ImageFormat } from '../types/analysis.js';

export interface OptimizedImageInfo {
  file_path: string;
  file_name: string;
  format: ImageFormat;
  width: number;
  height: number;
  size_bytes: number;
}

/**
 * Resize and encode a candidate image into a compact stored evidence frame
 * preserving aspect ratio and avoiding enlargement.
 */
export async function optimizeFrameFile(options: {
  inputPath: string;
  outputPath: string;
  maxDimension: number;
  quality: number;
  format: ImageFormat;
}): Promise<OptimizedImageInfo> {
  await fs.mkdir(path.dirname(options.outputPath), { recursive: true });

  const clampedQuality = Math.max(20, Math.min(95, Math.round(options.quality)));
  let pipeline = sharp(options.inputPath).resize({
    width: options.maxDimension,
    height: options.maxDimension,
    fit: 'inside',
    withoutEnlargement: true,
  });

  if (options.format === 'webp') {
    pipeline = pipeline.webp({ quality: clampedQuality, effort: 4 });
  } else {
    pipeline = pipeline.jpeg({ quality: clampedQuality, mozjpeg: true });
  }

  const info = await pipeline.toFile(options.outputPath);
  return {
    file_path: options.outputPath,
    file_name: path.basename(options.outputPath),
    format: options.format,
    width: info.width,
    height: info.height,
    size_bytes: info.size,
  };
}

/**
 * Re-encode an already stored frame on demand for bounded retrieval in `get_video_frames`.
 */
export async function encodeFrameBufferForResponse(options: {
  inputPath: string;
  maxDimension?: number;
  quality?: number;
  format?: ImageFormat;
}): Promise<{ buffer: Buffer; mimeType: string; width: number; height: number }> {
  const meta = await sharp(options.inputPath).metadata();
  const needsTransform =
    options.maxDimension !== undefined ||
    options.quality !== undefined ||
    options.format !== undefined;

  if (!needsTransform) {
    const buffer = await fs.readFile(options.inputPath);
    const ext = path.extname(options.inputPath).toLowerCase();
    const mimeType = ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : 'image/jpeg';
    return {
      buffer,
      mimeType,
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    };
  }

  let pipeline = sharp(options.inputPath);
  if (options.maxDimension !== undefined) {
    pipeline = pipeline.resize({
      width: options.maxDimension,
      height: options.maxDimension,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  const format =
    options.format ??
    (path.extname(options.inputPath).toLowerCase() === '.webp' ? 'webp' : 'jpeg');
  const quality = Math.max(20, Math.min(95, Math.round(options.quality ?? 75)));

  if (format === 'webp') {
    pipeline = pipeline.webp({ quality, effort: 4 });
  } else {
    pipeline = pipeline.jpeg({ quality, mozjpeg: true });
  }

  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  return {
    buffer: data,
    mimeType: format === 'webp' ? 'image/webp' : 'image/jpeg',
    width: info.width,
    height: info.height,
  };
}

/**
 * Transparent 512px-tile heuristic for estimating relative vision model image tile load.
 * Note: actual model token counts vary by AI client; this is reported strictly as a tile heuristic.
 */
export function estimateVisionTiles(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 1;
  return Math.max(1, Math.ceil(width / 512) * Math.ceil(height / 512));
}

/**
 * Compute pixel-level visual differences, changed bounding box, and an optional
 * highlighted PNG diff overlay between two stored frames.
 */
export async function compareTwoFrameFiles(options: {
  analysisId: string;
  first: {
    frame_id: string;
    timestamp_sec: number;
    timestamp_formatted: string;
    file_path: string;
    width: number;
    height: number;
  };
  second: {
    frame_id: string;
    timestamp_sec: number;
    timestamp_formatted: string;
    file_path: string;
    width: number;
    height: number;
  };
  includeDiffImage: boolean;
  pixelDiffThreshold?: number;
}): Promise<FrameComparisonResult> {
  const meta1 = await sharp(options.first.file_path).metadata();
  const meta2 = await sharp(options.second.file_path).metadata();

  const origW1 = meta1.width ?? options.first.width;
  const origH1 = meta1.height ?? options.first.height;
  const origW2 = meta2.width ?? options.second.width;
  const origH2 = meta2.height ?? options.second.height;
  const dimensionsMatched = origW1 === origW2 && origH1 === origH2;

  // Analyze at up to 640px wide for fast, high-precision pixel comparison.
  const analysisWidth = Math.max(16, Math.min(640, origW1 || 640));
  const analysisHeight = Math.max(
    16,
    Math.round(((origH1 || 360) / Math.max(1, origW1 || 640)) * analysisWidth),
  );

  const [rgb1, rgb2, hashGray1, hashGray2] = await Promise.all([
    sharp(options.first.file_path)
      .resize(analysisWidth, analysisHeight, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer(),
    sharp(options.second.file_path)
      .resize(analysisWidth, analysisHeight, { fit: 'fill' })
      .removeAlpha()
      .raw()
      .toBuffer(),
    sharp(options.first.file_path).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer(),
    sharp(options.second.file_path).greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer(),
  ]);

  const dhashDist = hammingDistance(
    computeDHashFromGray9x8(hashGray1),
    computeDHashFromGray9x8(hashGray2),
  );

  const pixelThreshold = options.pixelDiffThreshold ?? 22;
  const totalPixels = analysisWidth * analysisHeight;
  let absChannelSum = 0;
  let sqChannelSum = 0;
  let changedPixels = 0;

  let minChangedX = analysisWidth;
  let minChangedY = analysisHeight;
  let maxChangedX = -1;
  let maxChangedY = -1;

  const overlayBuffer = options.includeDiffImage ? Buffer.alloc(totalPixels * 3) : null;

  for (let y = 0; y < analysisHeight; y++) {
    for (let x = 0; x < analysisWidth; x++) {
      const pIdx = y * analysisWidth + x;
      const cIdx = pIdx * 3;
      const dr = Math.abs((rgb2[cIdx] ?? 0) - (rgb1[cIdx] ?? 0));
      const dg = Math.abs((rgb2[cIdx + 1] ?? 0) - (rgb1[cIdx + 1] ?? 0));
      const db = Math.abs((rgb2[cIdx + 2] ?? 0) - (rgb1[cIdx + 2] ?? 0));

      absChannelSum += dr + dg + db;
      sqChannelSum += dr * dr + dg * dg + db * db;

      const maxChannelDiff = Math.max(dr, dg, db);
      const isChanged = maxChannelDiff >= pixelThreshold;
      if (isChanged) {
        changedPixels++;
        if (x < minChangedX) minChangedX = x;
        if (y < minChangedY) minChangedY = y;
        if (x > maxChangedX) maxChangedX = x;
        if (y > maxChangedY) maxChangedY = y;
      }

      if (overlayBuffer) {
        const baseR = rgb2[cIdx] ?? 0;
        const baseG = rgb2[cIdx + 1] ?? 0;
        const baseB = rgb2[cIdx + 2] ?? 0;
        if (isChanged) {
          // Highlight changed pixels in vivid magenta/red while retaining background context.
          overlayBuffer[cIdx] = Math.min(255, Math.round(baseR * 0.35 + 220 * 0.65));
          overlayBuffer[cIdx + 1] = Math.round(baseG * 0.25);
          overlayBuffer[cIdx + 2] = Math.min(255, Math.round(baseB * 0.35 + 110 * 0.65));
        } else {
          overlayBuffer[cIdx] = Math.round(baseR * 0.55);
          overlayBuffer[cIdx + 1] = Math.round(baseG * 0.55);
          overlayBuffer[cIdx + 2] = Math.round(baseB * 0.55);
        }
      }
    }
  }

  // Compute 16x12 block MAE on luminance/mean RGB.
  const gridCols = 16;
  const gridRows = 12;
  const blockW = Math.max(1, Math.floor(analysisWidth / gridCols));
  const blockH = Math.max(1, Math.floor(analysisHeight / gridRows));
  let maxBlockMae = 0;
  let changedBlocks = 0;
  const totalBlocks = gridCols * gridRows;

  for (let by = 0; by < gridRows; by++) {
    for (let bx = 0; bx < gridCols; bx++) {
      let blockDiffSum = 0;
      let blockSamples = 0;
      const startY = by * blockH;
      const endY = Math.min(analysisHeight, (by + 1) * blockH);
      const startX = bx * blockW;
      const endX = Math.min(analysisWidth, (bx + 1) * blockW);

      for (let y = startY; y < endY; y++) {
        for (let x = startX; x < endX; x++) {
          const cIdx = (y * analysisWidth + x) * 3;
          blockDiffSum +=
            (Math.abs((rgb2[cIdx] ?? 0) - (rgb1[cIdx] ?? 0)) +
              Math.abs((rgb2[cIdx + 1] ?? 0) - (rgb1[cIdx + 1] ?? 0)) +
              Math.abs((rgb2[cIdx + 2] ?? 0) - (rgb1[cIdx + 2] ?? 0))) /
            3;
          blockSamples++;
        }
      }
      const blockMae = blockSamples > 0 ? blockDiffSum / blockSamples : 0;
      if (blockMae > maxBlockMae) maxBlockMae = blockMae;
      if (blockMae >= 8) changedBlocks++;
    }
  }

  const totalChannels = totalPixels * 3;
  const mae = totalChannels > 0 ? absChannelSum / totalChannels : 0;
  const rmse = totalChannels > 0 ? Math.sqrt(sqChannelSum / totalChannels) : 0;
  const changedPixelRatio = totalPixels > 0 ? changedPixels / totalPixels : 0;

  let changedBoundingBox: ComparisonRegion | null = null;
  if (maxChangedX >= minChangedX && maxChangedY >= minChangedY && origW1 > 0 && origH1 > 0) {
    const scaleX = origW1 / analysisWidth;
    const scaleY = origH1 / analysisHeight;
    changedBoundingBox = {
      x: Math.floor(minChangedX * scaleX),
      y: Math.floor(minChangedY * scaleY),
      width: Math.max(1, Math.ceil((maxChangedX - minChangedX + 1) * scaleX)),
      height: Math.max(1, Math.ceil((maxChangedY - minChangedY + 1) * scaleY)),
      changed_pixel_ratio: Math.round(changedPixelRatio * 10_000) / 10_000,
    };
  }

  const observations: string[] = [];
  if (changedPixelRatio < 0.002 && dhashDist <= 1 && maxBlockMae < 5) {
    observations.push(
      'Pixel-level measurements show near-identical frames with minimal visual difference.',
    );
  } else if (changedPixelRatio < 0.15 && maxBlockMae >= 12) {
    observations.push(
      `Localized visual change detected: ${(changedPixelRatio * 100).toFixed(2)}% of pixels changed across ${changedBlocks}/${totalBlocks} spatial blocks (peak block MAE=${maxBlockMae.toFixed(1)}).`,
    );
  } else {
    observations.push(
      `Broad visual difference detected: ${(changedPixelRatio * 100).toFixed(2)}% of pixels changed (MAE=${mae.toFixed(2)}, RMSE=${rmse.toFixed(2)}, dHash Hamming distance=${dhashDist}).`,
    );
  }

  if (changedBoundingBox) {
    observations.push(
      `Changed pixel bounding box in ${options.first.frame_id} coordinates: x=${changedBoundingBox.x}, y=${changedBoundingBox.y}, width=${changedBoundingBox.width}, height=${changedBoundingBox.height}.`,
    );
  }

  let diffImage: FrameComparisonResult['diff_image'] | undefined;
  if (overlayBuffer && changedPixels > 0) {
    const pngBuffer = await sharp(overlayBuffer, {
      raw: { width: analysisWidth, height: analysisHeight, channels: 3 },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();

    diffImage = {
      mime_type: 'image/png',
      base64: pngBuffer.toString('base64'),
      width: analysisWidth,
      height: analysisHeight,
      description:
        'Difference visualization overlay (magenta-highlighted pixels mark differences above threshold against dimmed second frame).',
    };
  }

  return {
    analysis_id: options.analysisId,
    first_frame: {
      frame_id: options.first.frame_id,
      timestamp_sec: options.first.timestamp_sec,
      timestamp_formatted: options.first.timestamp_formatted,
      width: origW1,
      height: origH1,
    },
    second_frame: {
      frame_id: options.second.frame_id,
      timestamp_sec: options.second.timestamp_sec,
      timestamp_formatted: options.second.timestamp_formatted,
      width: origW2,
      height: origH2,
    },
    time_delta_seconds:
      Math.round((options.second.timestamp_sec - options.first.timestamp_sec) * 1000) / 1000,
    metrics: {
      dhash_hamming_distance: dhashDist,
      mean_absolute_error: Math.round(mae * 100) / 100,
      root_mean_square_error: Math.round(rmse * 100) / 100,
      changed_pixel_ratio: Math.round(changedPixelRatio * 10_000) / 10_000,
      max_block_mae: Math.round(maxBlockMae * 100) / 100,
      changed_blocks: changedBlocks,
      total_blocks: totalBlocks,
      dimensions_matched: dimensionsMatched,
    },
    changed_bounding_box: changedBoundingBox,
    observations,
    limitations: [
      'Comparison is strictly based on pixel-difference and perceptual-hash computer-vision metrics.',
      'Semantic meaning of UI elements or visual objects is not inferred; inspect both frames or diff image to interpret intent.',
      ...(dimensionsMatched
        ? []
        : ['Frames had different stored dimensions; second frame was resized to match first before pixel comparison.']),
    ],
    ...(diffImage ? { diff_image: diffImage } : {}),
  };
}
