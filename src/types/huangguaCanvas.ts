/** Authenticated, public model facts for the canvas. No credentials or endpoint templates. */
export type CanvasMediaKind = 'image' | 'video';

export interface CanvasMediaPrice {
  spec: string;
  unit: 'image' | 'second' | 'estimated_second' | 'task';
  min: number;
  max: number;
}

export interface CanvasVideoInputVariant {
  resolution: string;
  seconds: number[];
  firstFrame: string;
  maxImages?: number;
  maxVideos?: number;
  maxAudio?: number;
  maxTotal?: number;
  framesCountAsImages: boolean;
  framesWithImages: boolean;
  framesWithAudio: boolean;
  frameAspectRatio?: string;
}

export interface CanvasRouteModel {
  id: string;
  name: string;
  family?: { id: string; name: string; variant: string; description: string; recommended: boolean };
  aliases: string[];
  /** A physical ID still authorized for an existing canvas, hidden from the new-model menu. */
  aliasOf?: string;
  prices: CanvasMediaPrice[];
  secondsByResolution?: Record<string, number[]>;
  defaultResolution?: string;
  inputs: CanvasVideoInputVariant[];
}
