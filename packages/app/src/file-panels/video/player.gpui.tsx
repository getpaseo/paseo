import { useEffect } from "react";
import type { FileVideoPlayerProps } from "./player";

export function FileVideoPlayer({ onError }: FileVideoPlayerProps) {
  useEffect(onError, [onError]);
  return null;
}
