import { DocumentFrame } from "./document-frame";

export function VideoSurface({ url, testID }: { url: string; testID?: string }) {
  return <DocumentFrame url={url} testID={testID} />;
}
