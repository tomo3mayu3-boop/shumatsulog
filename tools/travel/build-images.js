#!/usr/bin/env node
/**
 * Build travel article images from a source folder (Phase 1 iPhone pipeline).
 *
 * Reads raw photos (as attached from iPhone), and for each photo produces
 * AVIF + WebP at the requested variant widths plus a full size, writes them to
 * `images/travel/{folder}/`, generates a 1200x630 OG JPEG, and emits a build
 * fragment JSON (imageFolder / imagePrefix / orientation / photos[] / ogImage)
 * for the assembly step to merge into the ready JSON.
 *
 * It does NOT write prose, alt text, SEO, or sidebar — those are authored by
 * Claude in the assembly step. `alt` is emitted empty for Claude to fill.
 *
 * Privacy: sharp strips ALL input metadata by default (no withMetadata call),
 * so GPS / capture time / device model in the source EXIF are removed from every
 * output. EXIF orientation is baked in via .rotate() before it is dropped.
 *
 * Usage:
 *   node tools/travel/build-images.js --src <dir> --folder <name>
 *   node tools/travel/build-images.js --src drafts/incoming/sui --folder sui --prefix sui-
 *   node tools/travel/build-images.js --src <dir> --folder <name> --variants 400,800
 *   node tools/travel/build-images.js --src <dir> --folder <name> --dry-run
 *   node tools/travel/build-images.js --src <dir> --folder <name> --out-json drafts/travel-17.build.json
 *   node tools/travel/build-images.js --src <dir> --folder <name> --enhance natural          # 自然補正ON（WB±4%既定）
 *   node tools/travel/build-images.js --src <dir> --folder <name> --enhance natural --wb-clamp 0.08  # 風景など
 *   node tools/travel/build-images.js --src <dir> --folder <name> --enhance sns              # X向けに少し鮮やか
 *
 * 自然補正（--enhance, 既定OFF）:
 *   未指定なら従来どおり無補正で、出力はバイト完全一致。--enhance を付けた時だけ
 *   実物の印象を変えない範囲の軽い補正（自動WB＋暗部持ち上げ＋自動明るさ＋彩度微調整
 *   ＋軽いノイズ除去＋縮小後シャープ）を全バリアント＋OGに一律適用する。向き補正(.rotate)
 *   はON/OFFに関わらず常時。被写体/料理/湯気/空の生成・追加・消去は一切行わない。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const REPO_ROOT = path.resolve(__dirname, '../..');

const DEFAULT_VARIANTS = [400, 800];
const MAX_FULL_WIDTH = 1600;
const AVIF_QUALITY = 50;
const WEBP_QUALITY = 82;
const OG_QUALITY = 80;
const OG_WIDTH = 1200;
const OG_HEIGHT = 630;
const SRC_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif', '.tif', '.tiff'];
// Image category subdir under images/. --base selects one; default 'travel'
// keeps existing behavior byte-identical. Restricted to known categories so a
// typo can't scatter output into images/{typo}/.
const ALLOWED_BASES = ['travel', 'cooking', 'carwash', 'yurulog'];

// --- Natural auto-enhance (opt-in, --enhance) --------------------------------
// 既定(OFF)では一切呼ばれず、出力は従来とバイト完全一致。--enhance を付けた時だけ
// 「実物の印象を変えない範囲」の軽い補正を全バリアント＋OGに一律適用する。
//   - EXIF向き補正は既存の .rotate() が担当（補正ON/OFFに関わらず常に実施）
//   - 軽い自動WB（グレーワールド, 減衰+クランプ）＋暗部の軽い持ち上げ
//   - 軽い自動明るさ（平均輝度→目標, 減衰+クランプ）＋彩度の微調整
//   - 軽いノイズ除去(median) ＋ 縮小後の軽いシャープ(sharpen)
//   - SNSモードのみ、ごく軽いコントラストを追加
//
// 重要: sharp は .linear() を複数回呼ぶと「最後の1回」しか適用しない。
// そのため WB・暗部持ち上げ・(SNSの)コントラストはすべて 1回の .linear に合成する。
const ENHANCE_PROFILES = {
  natural: { saturation: 1.05, contrast: null,            sharpen: { sigma: 0.6, m1: 0.5, m2: 0.5 } },
  sns:     { saturation: 1.12, contrast: { a: 1.04, b: -5 }, sharpen: { sigma: 0.8, m1: 0.5, m2: 0.6 } },
};
const WB_DAMP = 0.5;           // グレーワールドWBの減衰（0=無効, 1=フル）
const WB_CLAMP_DEFAULT = 0.04; // チャンネル倍率クランプ既定 ±4%（料理の暖色を守る）
const BR_TARGET = 118, BR_DAMP = 0.6, BR_MIN = 0.92, BR_MAX = 1.10; // 自動明るさ
const SHADOW_GAIN = 0.97, SHADOW_LIFT = 6;                          // 暗部の軽い持ち上げ

function clampNum(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

/**
 * ソース画像の統計から WB倍率(per-ch)と明るさ係数を算出（1画像につき1回）。
 * @returns {Promise<{ wbMul: number[], brightness: number }>}
 */
async function analyzeEnhance(inputBuf, wbClamp) {
  const st = await sharp(inputBuf).rotate().stats();
  const r = st.channels[0], g = st.channels[1], b = st.channels[2];
  const meanGray = (r.mean + g.mean + b.mean) / 3;
  const raw = [meanGray / r.mean, meanGray / g.mean, meanGray / b.mean];
  const wbMul = raw.map(function (m) { return clampNum(1 + (m - 1) * WB_DAMP, 1 - wbClamp, 1 + wbClamp); });
  const lum = 0.299 * r.mean + 0.587 * g.mean + 0.114 * b.mean;
  const brightness = clampNum(1 + (BR_TARGET / lum - 1) * BR_DAMP, BR_MIN, BR_MAX);
  return { wbMul: wbMul, brightness: brightness };
}

/**
 * 補正オペレーションをパイプラインに挿入（.linear は必ず1回に合成）。
 * 合成式: WB → 暗部 → (SNSのみ)コントラスト を 1つの線形変換にまとめる
 *   y1 = SHADOW_GAIN*wbMul*x + SHADOW_LIFT            （WB + 暗部持ち上げ）
 *   y2 = a*y1 + b = (a*SHADOW_GAIN*wbMul)*x + (a*SHADOW_LIFT + b)  （コントラスト）
 */
function applyEnhance(pipeline, profile, an) {
  const ac = profile.contrast ? profile.contrast.a : 1;
  const bc = profile.contrast ? profile.contrast.b : 0;
  const A = an.wbMul.map(function (m) { return ac * SHADOW_GAIN * m; });
  const B = ac * SHADOW_LIFT + bc;
  return pipeline
    .linear(A, [B, B, B])
    .modulate({ brightness: an.brightness, saturation: profile.saturation })
    .median(3)
    .sharpen(profile.sharpen);
}

/**
 * @param {string[]} argv
 * @returns {{ src: string, folder: string, prefix: string, variants: number[], maxFull: number, dryRun: boolean, force: boolean, outJson: string|null }}
 */
function parseArgs(argv) {
  var args = {
    src: null,
    folder: null,
    prefix: null,
    base: 'travel',
    variants: DEFAULT_VARIANTS.slice(),
    maxFull: MAX_FULL_WIDTH,
    ogIndex: 1,
    dryRun: false,
    force: false,
    outJson: null,
    enhance: null,            // null=OFF（従来どおり）, 'natural' | 'sns'
    wbClamp: WB_CLAMP_DEFAULT, // --enhance 時のWBクランプ（既定 ±4%）
  };

  for (var i = 2; i < argv.length; i++) {
    var arg = argv[i];
    if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--force') {
      args.force = true;
    } else if (arg === '--src') {
      args.src = requireValue(argv, ++i, '--src');
    } else if (arg === '--folder') {
      args.folder = requireValue(argv, ++i, '--folder');
    } else if (arg === '--base') {
      // Image category subdir under images/. Default 'travel' keeps existing
      // behavior byte-identical; pass e.g. --base cooking for images/cooking/.
      args.base = requireValue(argv, ++i, '--base');
    } else if (arg === '--prefix') {
      args.prefix = requireValue(argv, ++i, '--prefix');
    } else if (arg === '--out-json') {
      args.outJson = requireValue(argv, ++i, '--out-json');
    } else if (arg === '--variants') {
      var raw = requireValue(argv, ++i, '--variants');
      args.variants = raw
        .split(',')
        .map(function (s) { return parseInt(s.trim(), 10); })
        .filter(function (n) { return Number.isFinite(n) && n > 0; });
    } else if (arg === '--max-full') {
      args.maxFull = parseInt(requireValue(argv, ++i, '--max-full'), 10);
    } else if (arg === '--og-index') {
      args.ogIndex = parseInt(requireValue(argv, ++i, '--og-index'), 10);
    } else if (arg === '--enhance') {
      // 自然な自動補正を有効化（既定はOFF）。natural=記事掲載用 / sns=X投稿用。
      args.enhance = requireValue(argv, ++i, '--enhance');
    } else if (arg === '--wb-clamp') {
      // --enhance 時のWBクランプ幅（0〜0.5）。例: 料理 0.04 / 風景 0.08。
      args.wbClamp = parseFloat(requireValue(argv, ++i, '--wb-clamp'));
    } else {
      fail('unknown option ' + arg);
    }
  }

  if (!args.src || !args.folder) {
    fail('Usage: node tools/travel/build-images.js --src <dir> --folder <name> [--base travel] [--prefix p-] [--variants 400,800] [--og-index 1] [--enhance natural|sns] [--wb-clamp 0.04] [--dry-run] [--force] [--out-json path]');
  }
  if (args.prefix === null) {
    args.prefix = args.folder + '-';
  }
  if (ALLOWED_BASES.indexOf(args.base) === -1) {
    fail('--base must be one of: ' + ALLOWED_BASES.join(', ') + ' (got "' + args.base + '")');
  }
  if (args.enhance !== null) {
    if (!ENHANCE_PROFILES.hasOwnProperty(args.enhance)) {
      fail('--enhance must be one of: ' + Object.keys(ENHANCE_PROFILES).join(', ') + ' (got "' + args.enhance + '")');
    }
    if (!Number.isFinite(args.wbClamp) || args.wbClamp < 0 || args.wbClamp > 0.5) {
      fail('--wb-clamp must be a number in [0, 0.5] (got "' + args.wbClamp + '")');
    }
  }
  return args;
}

function requireValue(argv, index, name) {
  if (index >= argv.length) {
    fail(name + ' requires a value');
  }
  return argv[index];
}

function fail(message) {
  console.error('Error: ' + message);
  process.exit(1);
}

/**
 * List candidate source image files, sorted by filename (index order).
 * @param {string} dir
 * @returns {string[]}
 */
function listSourceImages(dir) {
  var entries = fs.readdirSync(dir);
  var files = entries.filter(function (name) {
    var ext = path.extname(name).toLowerCase();
    return SRC_EXTS.indexOf(ext) !== -1;
  });
  files.sort(function (a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  });
  return files.map(function (name) { return path.join(dir, name); });
}

/**
 * Produce one encoded output buffer at a target width.
 * @param {Buffer} inputBuf
 * @param {'avif'|'webp'|'jpeg'} format
 * @param {number|null} width  null = full (capped by maxFull)
 * @param {number} maxFull
 * @returns {Promise<{ data: Buffer, info: { width: number, height: number } }>}
 */
function encode(inputBuf, format, width, maxFull, enhance) {
  var pipeline = sharp(inputBuf).rotate();
  if (enhance) {
    // 補正は .rotate() の直後に挿入。resize/sharpen の実行順は sharp 内部で
    // 固定（リサイズ後にフィルタ）なので「縮小後シャープ」は満たされる。
    pipeline = applyEnhance(pipeline, enhance.profile, enhance.analysis);
  }
  if (width === null) {
    pipeline = pipeline.resize({ width: maxFull, withoutEnlargement: true });
  } else {
    pipeline = pipeline.resize({ width: width, withoutEnlargement: true });
  }
  if (format === 'avif') {
    pipeline = pipeline.avif({ quality: AVIF_QUALITY });
  } else if (format === 'webp') {
    pipeline = pipeline.webp({ quality: WEBP_QUALITY });
  } else {
    pipeline = pipeline.jpeg({ quality: OG_QUALITY });
  }
  return pipeline.toBuffer({ resolveWithObject: true });
}

/**
 * Cover-crop OG image (1200x630 JPEG) from the hero photo.
 * @param {Buffer} inputBuf
 * @returns {Promise<Buffer>}
 */
function encodeOg(inputBuf, enhance) {
  var pipeline = sharp(inputBuf).rotate();
  if (enhance) {
    pipeline = applyEnhance(pipeline, enhance.profile, enhance.analysis);
  }
  return pipeline
    .resize(OG_WIDTH, OG_HEIGHT, { fit: 'cover' })
    .jpeg({ quality: OG_QUALITY })
    .toBuffer();
}

function writeFileMaybe(targetPath, buffer, dryRun) {
  if (dryRun) {
    return;
  }
  fs.writeFileSync(targetPath, buffer);
}

async function main() {
  var args = parseArgs(process.argv);

  var srcDir = path.resolve(args.src);
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    fail('source directory not found: ' + srcDir);
  }

  var sources = listSourceImages(srcDir);
  if (sources.length === 0) {
    fail('no source images (' + SRC_EXTS.join(', ') + ') in ' + srcDir);
  }

  var targetDir = path.join(REPO_ROOT, 'images', args.base, args.folder);
  var relTargetDir = 'images/' + args.base + '/' + args.folder;

  // Collision guard (unless --force / --dry-run).
  if (fs.existsSync(targetDir) && !args.force && !args.dryRun) {
    var existing = fs.readdirSync(targetDir).filter(function (n) {
      return n.indexOf(args.prefix) === 0;
    });
    if (existing.length > 0) {
      fail(relTargetDir + ' already has files with prefix "' + args.prefix + '". Use --force to overwrite.');
    }
  }

  if (!args.dryRun) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  var smallerVariants = args.variants.slice().sort(function (a, b) { return a - b; });
  var photos = [];
  var writtenCount = 0;

  console.error('Source: ' + srcDir + ' (' + sources.length + ' image(s))');
  console.error('Target: ' + relTargetDir + '  prefix="' + args.prefix + '"');

  // 補正プロファイル（--enhance 指定時のみ）。未指定なら enhanceProfile は null で
  // 以降 encode に enhance を渡さず、出力は従来とバイト完全一致。
  var enhanceProfile = args.enhance ? ENHANCE_PROFILES[args.enhance] : null;
  if (enhanceProfile) {
    console.error('Enhance: ' + args.enhance + ' (wb-clamp ±' + (args.wbClamp * 100).toFixed(0) + '%)');
  }

  for (var i = 0; i < sources.length; i++) {
    var index = i + 1;
    var inputBuf;
    try {
      inputBuf = fs.readFileSync(sources[i]);
    } catch (err) {
      fail('cannot read ' + sources[i]);
    }

    // この画像の補正パラメータを1回だけ解析（WB倍率・明るさ係数）。
    var enhance = null;
    if (enhanceProfile) {
      enhance = { profile: enhanceProfile, analysis: await analyzeEnhance(inputBuf, args.wbClamp) };
    }

    var fullWebp;
    try {
      fullWebp = await encode(inputBuf, 'webp', null, args.maxFull, enhance);
    } catch (err) {
      fail('cannot decode ' + path.basename(sources[i]) + ' (' + err.message + '). ' +
        'If this is a HEIC file, re-share it as JPEG/PNG.');
    }

    var fullWidth = fullWebp.info.width;
    var fullHeight = fullWebp.info.height;
    var base = path.join(targetDir, args.prefix + index);

    // Full size (no width suffix).
    var fullAvif = await encode(inputBuf, 'avif', null, args.maxFull, enhance);
    writeFileMaybe(base + '.webp', fullWebp.data, args.dryRun);
    writeFileMaybe(base + '.avif', fullAvif.data, args.dryRun);
    writtenCount += 2;

    // Smaller variants strictly narrower than the full width.
    var appliedVariants = [];
    for (var v = 0; v < smallerVariants.length; v++) {
      var w = smallerVariants[v];
      if (w >= fullWidth) {
        continue;
      }
      var vAvif = await encode(inputBuf, 'avif', w, args.maxFull, enhance);
      var vWebp = await encode(inputBuf, 'webp', w, args.maxFull, enhance);
      writeFileMaybe(base + '-' + w + '.webp', vWebp.data, args.dryRun);
      writeFileMaybe(base + '-' + w + '.avif', vAvif.data, args.dryRun);
      writtenCount += 2;
      appliedVariants.push(w);
    }

    var variantsArray = appliedVariants.concat([fullWidth]);
    photos.push({
      index: index,
      alt: '',
      width: fullWidth,
      height: fullHeight,
      variants: variantsArray,
    });

    console.error(
      '  [' + index + '] ' + path.basename(sources[i]) +
      ' → ' + fullWidth + 'x' + fullHeight +
      ' variants=' + variantsArray.join('/')
    );
  }

  // OG image (JPEG 1200x630, no WebP — X can't render WebP OG cards).
  // Defaults to the hero photo; use --og-index to pick a landscape shot.
  if (args.ogIndex < 1 || args.ogIndex > sources.length) {
    fail('--og-index ' + args.ogIndex + ' out of range (1-' + sources.length + ')');
  }
  var ogFilename = args.prefix + 'og.jpg';
  var ogSrcBuf = fs.readFileSync(sources[args.ogIndex - 1]);
  var ogEnhance = enhanceProfile
    ? { profile: enhanceProfile, analysis: await analyzeEnhance(ogSrcBuf, args.wbClamp) }
    : null;
  var ogBuf = await encodeOg(ogSrcBuf, ogEnhance);
  writeFileMaybe(path.join(targetDir, ogFilename), ogBuf, args.dryRun);
  writtenCount += 1;
  if (args.ogIndex !== 1) {
    console.error('  OG source: photo ' + args.ogIndex);
  }

  var orientation = photos[0].width >= photos[0].height ? 'landscape' : 'portrait';

  var fragment = {
    imageFolder: args.folder,
    imagePrefix: args.prefix,
    orientation: orientation,
    photos: photos,
    ogImage: { filename: ogFilename, width: OG_WIDTH, height: OG_HEIGHT },
  };

  var fragmentJson = JSON.stringify(fragment, null, 2) + '\n';

  if (args.outJson) {
    if (!args.dryRun) {
      fs.writeFileSync(path.resolve(args.outJson), fragmentJson, 'utf8');
      console.error('Build fragment written: ' + args.outJson);
    } else {
      console.error('Dry run — would write build fragment to: ' + args.outJson);
    }
  }

  // Fragment always goes to stdout so the assembly step can capture it.
  process.stdout.write(fragmentJson);

  console.error(
    (args.dryRun ? 'Dry run OK: would write ' : 'Wrote ') +
    writtenCount + ' file(s) to ' + relTargetDir +
    ' (' + photos.length + ' photo(s), OG ' + ogFilename + ')'
  );
}

main().catch(function (err) {
  console.error('Error: ' + (err && err.message ? err.message : err));
  process.exit(1);
});
