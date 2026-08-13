import "./index.css";
import { Composition } from "remotion";
import { ShortVideo, calculateShortVideoMetadata } from "./Composition";
import type { Props } from "./Composition";

const defaultProps: Props = {
  project_id: "preview",
  composition: "ShortVideo",
  timeline: {
    format: { width: 1080, height: 1920, fps: 30, aspect_ratio: "9:16" },
    scenes: [],
    captions: { phrases: [] },
  },
  assets: {},
  audio: {
    voice_file: null,
    voice_volume: 1,
    music_volume: 0,
    sfx_volume: 0,
  },
};

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="ShortVideo"
        component={ShortVideo}
        durationInFrames={300}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={defaultProps}
        calculateMetadata={calculateShortVideoMetadata}
      />
    </>
  );
};