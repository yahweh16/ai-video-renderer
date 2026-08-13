import React from "react";
import {
  AbsoluteFill,
  Audio,
  OffthreadVideo,
  Sequence,
  useCurrentFrame,
  useVideoConfig,
  interpolate,
  Easing,
} from "remotion";

// ============================================================
// TYPES — mirrors exactly what n8n's "43 - Build Remotion Render
// Body" node sends as the POST /render JSON body.
// ============================================================

export type Scene = {
  scene_id: number;
  start: number; // seconds
  duration: number; // seconds
  video_asset: string; // key into `assets`
  crop?: "cover" | "contain";
  scale?: number;
  position?: { x: number; y: number };
  effect?:
    | "zoom_in"
    | "zoom_out"
    | "pan_left"
    | "pan_right"
    | "slow_push"
    | "fade"
    | "crossfade"
    | "none";
  transition?: "cut" | "fade" | "crossfade";
};

export type CaptionWord = {
  text: string;
  start: number;
  end: number;
  highlight: boolean;
};

export type CaptionPhrase = {
  start: number;
  end: number;
  words: CaptionWord[];
};

export type CaptionsBlock = {
  style?: string;
  position?: string;
  primary_color?: string;
  highlight_color?: string;
  animation?: string;
  phrases?: CaptionPhrase[];
};

export type TimelineFormat = {
  width: number;
  height: number;
  fps: number;
  aspect_ratio?: string;
};

export type Asset = {
  filename?: string;
  mimeType: string;
  base64?: string; // Studio-preview convenience only
  url?: string; // preferred for actual renders - server.js writes assets to
  // disk and serves them here instead of embedding multi-MB base64 data:
  // URIs, which was causing "waiting for the page to render... timeout"
  // errors once a project had more than a couple of video scenes.
};

export type Props = {
  project_id: string;
  composition?: string;
  timeline: {
    format: TimelineFormat;
    scenes: Scene[];
    captions?: CaptionsBlock;
  };
  assets: Record<string, Asset | null>;
  audio: {
    voice_file: Asset | null;
    voice_volume?: number;
    music_volume?: number;
    sfx_volume?: number;
  };
};

// ============================================================
// HELPERS
// ============================================================

function resolveAssetSrc(asset?: Asset | null): string | null {
  if (!asset) return null;
  if (asset.url) return asset.url;
  if (asset.base64) return `data:${asset.mimeType};base64,${asset.base64}`;
  return null;
}

const TRANSITION_FRAMES = 15; // ~0.5s at 30fps, used for fade/crossfade edges

// ============================================================
// SINGLE SCENE LAYER — handles crop/scale/position + effect
// ============================================================

const SceneLayer: React.FC<{ scene: Scene; src: string }> = ({
  scene,
  src,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const effect = scene.effect || "none";
  const baseScale = scene.scale ?? 1;
  const posX = scene.position?.x ?? 0;
  const posY = scene.position?.y ?? 0;

  let scale = baseScale;
  let translateX = posX;
  let translateY = posY;

  const progress = interpolate(frame, [0, Math.max(durationInFrames - 1, 1)], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.linear,
  });

  switch (effect) {
    case "zoom_in":
      scale = baseScale * interpolate(progress, [0, 1], [1, 1.15]);
      break;
    case "zoom_out":
      scale = baseScale * interpolate(progress, [0, 1], [1.15, 1]);
      break;
    case "slow_push":
      scale = baseScale * interpolate(progress, [0, 1], [1, 1.08]);
      break;
    case "pan_left":
      translateX = posX + interpolate(progress, [0, 1], [3, -3]);
      scale = baseScale * 1.08;
      break;
    case "pan_right":
      translateX = posX + interpolate(progress, [0, 1], [-3, 3]);
      scale = baseScale * 1.08;
      break;
    default:
      break;
  }

  // Fade / crossfade edges (per-scene opacity ramp at start/end)
  let opacity = 1;
  if (scene.transition === "fade" || scene.transition === "crossfade" || effect === "fade" || effect === "crossfade") {
    const inRamp = interpolate(frame, [0, TRANSITION_FRAMES], [0, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
    const outRamp = interpolate(
      frame,
      [durationInFrames - TRANSITION_FRAMES, durationInFrames],
      [1, 0],
      { extrapolateLeft: "clamp", extrapolateRight: "clamp" }
    );
    opacity = Math.min(inRamp, outRamp);
  }

  const objectFit = scene.crop === "contain" ? "contain" : "cover";

  return (
    <AbsoluteFill style={{ opacity, overflow: "hidden", backgroundColor: "#000" }}>
      <AbsoluteFill
        style={{
          transform: `scale(${scale}) translate(${translateX}%, ${translateY}%)`,
        }}
      >
        <OffthreadVideo
          src={src}
          muted
          style={{
            width: "100%",
            height: "100%",
            objectFit,
          }}
        />
      </AbsoluteFill>
    </AbsoluteFill>
  );
};

// ============================================================
// CAPTIONS LAYER — driven ONLY by real ElevenLabs-derived
// phrases/words computed in n8n Stage 6 (never AI-guessed here).
// ============================================================

const CaptionsLayer: React.FC<{ captions?: CaptionsBlock }> = ({
  captions,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;

  const phrases = captions?.phrases || [];
  const active = phrases.find((p) => t >= p.start && t <= p.end);
  if (!active) return null;

  const primary = captions?.primary_color || "#FFFFFF";
  const highlight = captions?.highlight_color || "#FFD700";
  const position = captions?.position || "center";

  const justify =
    position === "top" ? "flex-start" : position === "bottom" ? "flex-end" : "center";

  return (
    <AbsoluteFill
      style={{
        justifyContent: justify,
        alignItems: "center",
        paddingBottom: position === "bottom" ? 160 : 0,
        paddingTop: position === "top" ? 160 : 0,
      }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "center",
          maxWidth: "85%",
          fontSize: 64,
          fontWeight: 800,
          fontFamily: "Arial, Helvetica, sans-serif",
          textShadow: "0 4px 12px rgba(0,0,0,0.8)",
          gap: "0 16px",
        }}
      >
        {active.words.map((w, i) => (
          <span
            key={i}
            style={{ color: w.highlight ? highlight : primary }}
          >
            {w.text}
          </span>
        ))}
      </div>
    </AbsoluteFill>
  );
};

// ============================================================
// ROOT COMPOSITION COMPONENT
// ============================================================

export const ShortVideo: React.FC<Props> = ({ timeline, assets, audio }) => {
  const { fps } = useVideoConfig();
  const scenes = timeline?.scenes || [];
  const voiceSrc = resolveAssetSrc(audio?.voice_file);

  return (
    <AbsoluteFill style={{ backgroundColor: "#000000" }}>
      {scenes.map((scene) => {
        const asset = assets?.[scene.video_asset];
        const src = resolveAssetSrc(asset);
        const from = Math.round(scene.start * fps);
        const durationInFrames = Math.max(Math.round(scene.duration * fps), 1);

        if (!src) {
          // Missing asset for this scene - render a visible black
          // placeholder instead of crashing the whole render (spec:
          // "Never assume a Pexels result exists" - fail loudly but
          // don't take down the entire video).
          return (
            <Sequence
              key={scene.scene_id}
              from={from}
              durationInFrames={durationInFrames}
            >
              <AbsoluteFill style={{ backgroundColor: "#111" }} />
            </Sequence>
          );
        }

        return (
          <Sequence
            key={scene.scene_id}
            from={from}
            durationInFrames={durationInFrames}
          >
            <SceneLayer scene={scene} src={src} />
          </Sequence>
        );
      })}

      <CaptionsLayer captions={timeline?.captions} />

      {voiceSrc && (
        <Audio src={voiceSrc} volume={audio?.voice_volume ?? 1} />
      )}
    </AbsoluteFill>
  );
};

// ============================================================
// calculateMetadata — derives durationInFrames/width/height/fps
// from the ACTUAL timeline sent by n8n, instead of relying on
// hard-coded defaultProps (spec: never trust stale/placeholder
// values once real data is passed in).
// ============================================================

export const calculateShortVideoMetadata = ({
  props,
}: {
  props: Props;
}) => {
  const fmt = props?.timeline?.format;
  const scenes = props?.timeline?.scenes || [];
  const fps = fmt?.fps || 30;
  const width = fmt?.width || 1080;
  const height = fmt?.height || 1920;

  // FAIL LOUD instead of silently defaulting to a 1-second video. A 1s
  // "successful" render with no scenes is worse than an explicit render
  // failure - it hides exactly the bug we need to see (empty/missing
  // timeline.scenes reaching this composition). This only applies to
  // ACTUAL render calls (inputProps supplied) - the Studio preview with
  // empty defaultProps.timeline.scenes is expected and handled separately
  // by checking project_id === "preview".
  if (scenes.length === 0 && props?.project_id !== "preview") {
    throw new Error(
      "[ShortVideo] calculateMetadata received ZERO scenes in " +
        "props.timeline.scenes for project_id=" +
        JSON.stringify(props?.project_id) +
        ". This means the render request body did not actually contain " +
        "the timeline scenes n8n built - check the request body size " +
        "(base64 assets can exceed the server's JSON body limit) and the " +
        "shape of inputProps sent by \"44 - Trigger Remotion Render\"."
    );
  }

  const endSeconds = scenes.reduce(
    (max, s) => Math.max(max, (s.start || 0) + (s.duration || 0)),
    0
  );
  const durationInFrames = Math.max(Math.round(endSeconds * fps), fps); // at least 1s

  return {
    fps,
    width,
    height,
    durationInFrames,
  };
};