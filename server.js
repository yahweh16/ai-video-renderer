const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { bundle } = require("@remotion/bundler");
const { renderMedia, selectComposition, openBrowser } = require("@remotion/renderer");

const app = express();

app.use(cors());
// Raised from 10mb: base64-encoded Pexels video assets (even a single HD
// clip a few MB in size) inflate ~33% once base64-encoded, and a body over
// the limit is silently rejected by Express BEFORE the /render route ever
// runs - which can look like "it rendered but came out wrong" instead of
// a clear error.
app.use(express.json({ limit: "80mb" }));

const PORT = process.env.PORT || 3001;

const jobs = new Map();

// ----------------------------------------------------
// PERSISTENT BROWSER INSTANCE
//
// Launching a fresh headless Chrome for every single render is slow and,
// on machines where antivirus real-time scanning inspects the executable
// on every cold start, can blow past Remotion's ~25s browser-connect
// timeout entirely (TimeoutError: Timed out after 25000 ms while trying
// to connect to the browser!). Opening the browser ONCE here and reusing
// it for every render is both much faster and far more reliable.
// ----------------------------------------------------
let browserInstancePromise = null;

function getBrowserInstance() {
  if (!browserInstancePromise) {
    console.log("[DEBUG] Launching persistent headless browser instance...");
    browserInstancePromise = openBrowser("chrome-headless-shell").then((b) => {
      console.log("[DEBUG] Persistent browser instance ready.");
      return b;
    });
  }
  return browserInstancePromise;
}

const OUTPUT_DIR = path.join(__dirname, "renders");
const TMP_ASSETS_DIR = path.join(__dirname, "tmp-assets");

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}
if (!fs.existsSync(TMP_ASSETS_DIR)) {
  fs.mkdirSync(TMP_ASSETS_DIR, { recursive: true });
}

// ----------------------------------------------------
// Write a base64 asset to a temp file and return a servable URL instead
// of the raw base64 string. Passing large (multi-MB) base64 data: URIs
// directly as React props into the headless Chromium render page is slow
// to serialize and decode and causes "waiting for the page to render...
// timeout" errors once you have several video assets. Writing to disk and
// referencing by URL is dramatically faster and more reliable.
// ----------------------------------------------------
function extFromMime(mimeType) {
  if (!mimeType) return "bin";
  if (mimeType.includes("mp4")) return "mp4";
  if (mimeType.includes("mpeg")) return "mp3";
  if (mimeType.includes("wav")) return "wav";
  const parts = mimeType.split("/");
  return parts[1] || "bin";
}

function writeAssetToTemp(jobId, key, asset, serverBaseUrl) {
  if (!asset || !asset.base64) return null;
  const jobDir = path.join(TMP_ASSETS_DIR, jobId);
  if (!fs.existsSync(jobDir)) {
    fs.mkdirSync(jobDir, { recursive: true });
  }
  const ext = extFromMime(asset.mimeType);
  const filename = `${key}.${ext}`;
  const filePath = path.join(jobDir, filename);
  fs.writeFileSync(filePath, Buffer.from(asset.base64, "base64"));
  return {
    filename: asset.filename || filename,
    mimeType: asset.mimeType,
    url: `${serverBaseUrl}/tmp-assets/${jobId}/${filename}`,
  };
}

function resolveAssetsToUrls(jobId, inputProps, serverBaseUrl) {
  const resolved = JSON.parse(JSON.stringify({
    ...inputProps,
    assets: {},
    audio: { ...inputProps.audio, voice_file: null },
  }));

  const rawAssets = inputProps.assets || {};
  for (const key of Object.keys(rawAssets)) {
    resolved.assets[key] = writeAssetToTemp(jobId, key, rawAssets[key], serverBaseUrl);
  }

  if (inputProps.audio?.voice_file) {
    resolved.audio.voice_file = writeAssetToTemp(
      jobId,
      "voice_track",
      inputProps.audio.voice_file,
      serverBaseUrl
    );
  }

  return resolved;
}

// --------------------------------------------------
// Health check
// --------------------------------------------------

app.get("/", (req, res) => {
  res.json({
    service: "AI Video Remotion Renderer",
    status: "online",
    remotion: "4.0.507",
  });
});

// --------------------------------------------------
// POST /render
// --------------------------------------------------

app.post("/render", async (req, res) => {
  const jobId = crypto.randomUUID();
  const host = req.get("host") || `localhost:${PORT}`;
  const protocol = req.protocol || "http";
  const serverBaseUrl = `${protocol}://${host}`;

  // ---- DIAGNOSTIC LOG (temporary) ----------------
  // Prints exactly what n8n sent, BEFORE anything else touches it, so we
  // can see whether timeline.scenes actually arrived populated.
  const inputProps = req.body?.inputProps || {};
  const scenes = inputProps?.timeline?.scenes;
  console.log("========================================");
  console.log("[DEBUG] POST /render received");
  console.log("[DEBUG] compositionId:", req.body?.compositionId);
  console.log("[DEBUG] project_id:", inputProps?.project_id);
  console.log("[DEBUG] timeline present:", !!inputProps?.timeline);
  console.log("[DEBUG] scenes is array:", Array.isArray(scenes));
  console.log("[DEBUG] scenes length:", Array.isArray(scenes) ? scenes.length : "N/A");
  if (Array.isArray(scenes)) {
    console.log(
      "[DEBUG] scenes summary:",
      JSON.stringify(
        scenes.map((s) => ({
          scene_id: s.scene_id,
          start: s.start,
          duration: s.duration,
          video_asset: s.video_asset,
        }))
      )
    );
  }
  const assetKeys = inputProps?.assets ? Object.keys(inputProps.assets) : [];
  console.log("[DEBUG] asset keys:", assetKeys);
  console.log(
    "[DEBUG] approx request body size (bytes):",
    JSON.stringify(req.body).length
  );
  console.log("========================================");
  // -------------------------------------------------

  jobs.set(jobId, {
    id: jobId,
    status: "QUEUED",
    progress: 0,
    video: null,
    output: null,
    error: null,
  });

  res.status(202).json({
    render_id: jobId,
    status: "QUEUED",
  });

  runRender(jobId, req.body, serverBaseUrl).catch((error) => {
    console.error("Render error:", error);

    const job = jobs.get(jobId);

    if (job) {
      job.status = "FAILED";
      job.error = error.message;
      jobs.set(jobId, job);
    }
  });
});

// --------------------------------------------------
// GET /render/:id/status
// --------------------------------------------------

app.get("/render/:id/status", (req, res) => {
  const job = jobs.get(req.params.id);

  if (!job) {
    return res.status(404).json({
      status: "NOT_FOUND",
      error: "Render job not found",
    });
  }

  res.json(job);
});

// --------------------------------------------------
// Render function
// --------------------------------------------------

async function runRender(jobId, inputData, serverBaseUrl) {
  const job = jobs.get(jobId);

  try {
    job.status = "RENDERING";
    job.progress = 5;

    // ----------------------------------------------
    // Bundle Remotion project
    // ----------------------------------------------

    const entryPoint = path.join(__dirname, "src", "index.ts");

    const [bundleLocation, puppeteerInstance] = await Promise.all([
      bundle({
        entryPoint,
        onProgress: (progress) => {
          const currentJob = jobs.get(jobId);

          if (currentJob) {
            currentJob.progress = Math.max(5, Math.round(progress * 20));

            jobs.set(jobId, currentJob);
          }
        },
      }),
      getBrowserInstance(),
    ]);

    // ----------------------------------------------
    // Select composition
    // ----------------------------------------------

    const compositionId = inputData.compositionId || "ShortVideo";
    const rawInputProps = inputData.inputProps || {};

    // Write large base64 assets to disk once, then reference them by URL
    // for BOTH selectComposition and renderMedia - this is what fixes the
    // "waiting for the page to render... timeout" error on multi-scene
    // projects with several MB of video/audio.
    const inputProps = resolveAssetsToUrls(jobId, rawInputProps, serverBaseUrl);

    console.log(
      "[DEBUG] Resolved asset URLs:",
      JSON.stringify(
        Object.fromEntries(
          Object.entries(inputProps.assets || {}).map(([k, v]) => [k, v?.url || null])
        )
      )
    );
    console.log("[DEBUG] Resolved voice URL:", inputProps.audio?.voice_file?.url || null);

    const composition = await selectComposition({
      serveUrl: bundleLocation,
      id: compositionId,
      inputProps,
      puppeteerInstance,
    });

    console.log(
      `[DEBUG] selectComposition resolved durationInFrames=${composition.durationInFrames} fps=${composition.fps} (=> ${(composition.durationInFrames / composition.fps).toFixed(2)}s)`
    );

    const outputPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);

    // Calculate duration in seconds
    const durationSeconds = composition.durationInFrames / composition.fps;

    // ----------------------------------------------
    // Render MP4
    // ----------------------------------------------

    await renderMedia({
      composition,
      serveUrl: bundleLocation,
      codec: "h264",
      outputLocation: outputPath,

      inputProps,
      puppeteerInstance,

      onProgress: ({ progress }) => {
        const currentJob = jobs.get(jobId);

        if (currentJob) {
          currentJob.progress = 30 + Math.round(progress * 70);

          jobs.set(jobId, currentJob);
        }
      },
    });

    // ----------------------------------------------
    // Completed
    // ----------------------------------------------

    const currentJob = jobs.get(jobId);

    if (currentJob) {
      currentJob.status = "COMPLETED";
      currentJob.progress = 100;

      const videoUrl = `${serverBaseUrl}/renders/${jobId}.mp4`;

      currentJob.video = {
        url: videoUrl,
        path: outputPath,
        duration_seconds: durationSeconds,
      };

      // n8n's "49 - Check Render Status" reads BOTH nested (video.url) and
      // top-level (video_url) shapes depending on the code node version in
      // use - expose both so it works either way.
      currentJob.video_url = videoUrl;
      currentJob.output_url = videoUrl;
      currentJob.duration_seconds = durationSeconds;

      currentJob.output = {
        filename: `${jobId}.mp4`,
        path: outputPath,
        url: videoUrl,
        duration_seconds: durationSeconds,
      };

      jobs.set(jobId, currentJob);
    }

    console.log(`Render completed: ${jobId} (${durationSeconds.toFixed(2)}s)`);
  } catch (error) {
    const currentJob = jobs.get(jobId);

    if (currentJob) {
      currentJob.status = "FAILED";
      currentJob.error = error.message;

      jobs.set(jobId, currentJob);
    }

    throw error;
  }
}

// --------------------------------------------------
// Serve rendered videos
// --------------------------------------------------

app.use("/renders", express.static(OUTPUT_DIR));
app.use("/tmp-assets", express.static(TMP_ASSETS_DIR));

// --------------------------------------------------
// Start server
// --------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log("");
  console.log("========================================");
  console.log(" AI VIDEO REMOTION RENDER SERVER");
  console.log("========================================");
  console.log(`Server: http://localhost:${PORT}`);
  console.log(`Health: http://localhost:${PORT}/`);
  console.log("");
  console.log("POST /render");
  console.log("GET  /render/:id/status");
  console.log("========================================");

  // Pre-warm the headless browser at startup instead of on the first
  // request, so the very first render doesn't also pay the cold-launch
  // cost on top of bundling.
  getBrowserInstance().catch((err) => {
    console.error("[DEBUG] Failed to pre-warm browser instance:", err.message);
  });
});