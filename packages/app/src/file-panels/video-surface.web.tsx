import type { CSSProperties } from "react";

const videoStyle: CSSProperties = {
  width: "100%",
  height: "100%",
  objectFit: "contain",
  backgroundColor: "black",
};

export function VideoSurface({ url, testID }: { url: string; testID?: string }) {
  return (
    <video
      data-testid={testID}
      src={url}
      controls
      playsInline
      preload="metadata"
      style={videoStyle}
    />
  );
}
