// Wire protocol with the Python gateway (avsim/server/app.py).

export type Zone = "IN_PATH" | "EGO_LANE" | "ADJACENT_LEFT" | "ADJACENT_RIGHT" | "OTHER";

export interface SceneObject {
  id: string;
  source: "fused" | "camera" | "lidar" | "camera_no_range";
  category: "VEHICLE" | "VRU" | "TRAFFIC_CONTROL" | "UNCLASSIFIED";
  class: string | null;
  confidence: number | null;
  track_id: number | null;
  bbox: [number, number, number, number] | null;
  x: number | null;
  y: number | null;
  range_m: number | null;
  closing_mps: number | null;
  ttc_s: number | null;
  zone: Zone;
  lane: number | null;
  cut_in: boolean;
}

export interface Alert {
  code: string;
  level: "critical" | "warning" | "info";
  text: string;
  side?: "left" | "right";
}

export interface SimEvent {
  t: number;
  level: string;
  code: string;
  text: string;
}

export interface LaneOverlay {
  index: number;
  is_ego: boolean;
  left_img: number[][];
  right_img: number[][];
  left_ego: number[][];
  right_ego: number[][];
}

export interface State {
  type: "state";
  frame_id: number;
  display_frame_id: number;
  sim_time: number;
  status: "running" | "ended" | "idle";
  end_reason: string | null;
  mode: "manual" | "autopilot";
  view: "fpv" | "chase";
  fps: number | null;
  real_time_factor: number | null;
  paused: boolean;
  pip: boolean;
  autopilot_engine: string;
  ego: {
    speed_kmh: number; steer_cmd: number; steer_deg: number; throttle: number; brake: number;
    position: number[]; heading_deg: number;
  };
  driver_input: { throttle: number; brake: number; steer: number };
  lane: {
    source: string; lane_index: number; lane_count: number; lateral_offset_m: number; lane_width_m: number;
    is_curve: boolean;
  } | null;
  lidar: { front_m: number | null; min_m: number | null };
  perception: {
    ready: boolean; alive: boolean; device: string | null; fps: number; inference_ms: number | null;
    end_to_end_ms: number | null; age_frames: number | null; frame_id: number | null;
    objects: unknown[];
  } | null;
  scene: { objects: SceneObject[]; lead_id: string | null; lidar_points: number[][]; n_lidar_clusters: number } | null;
  alerts: Alert[];
  decision: {
    state: string; target_kmh: number; reason: string; lead_id: string | null; lead_range_m: number | null;
    lead_ttc_s: number | null; aeb: boolean; aeb_source: string | null;
  } | null;
  events: SimEvent[];
  route_completion: number;
  overlay: {
    source: string; lanes: LaneOverlay[]; path_img: number[][]; path_ego: number[][];
    corridor_left_img: number[][]; corridor_right_img: number[][]; objects_img: Record<string, number[]>;
    camera: { width: number; height: number };
  };
  config: { set_speed_kmh: number; speed_limit_kmh: number; time_headway_s: number; map: string; seed: number;
    traffic_density: number };
  recording?: { active: boolean; elapsed_s: number; id: string | null } | null;
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
  sim: Record<string, unknown>;
  decision: Record<string, unknown>;
}

export type ServerMsg =
  | State
  | { type: "hello"; status: string; session: unknown }
  | { type: "session"; status: string; session?: unknown; info?: unknown }
  | { type: "status"; text: string }
  | { type: "error"; traceback: string }
  | { type: "recording"; [k: string]: unknown };

export interface FrameMsg {
  frameId: number;
  kind: 0 | 1; // 0 = main view, 1 = picture-in-picture (FPV while in chase view)
  bitmap: ImageBitmap;
}

type Handlers = {
  onJson: (m: ServerMsg) => void;
  onFrame: (f: FrameMsg) => void;
  onOpen: () => void;
  onClose: () => void;
};

export class Link {
  private ws: WebSocket | null = null;
  private closed = false;

  constructor(private h: Handlers) {}

  connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.h.onOpen();
    ws.onclose = () => {
      this.h.onClose();
      if (!this.closed) setTimeout(() => this.connect(), 1000);
    };
    ws.onmessage = async (ev) => {
      if (typeof ev.data === "string") {
        this.h.onJson(JSON.parse(ev.data));
        return;
      }
      const buf = ev.data as ArrayBuffer;
      const dv = new DataView(buf);
      if (dv.getUint32(0, false) !== 0x41564631) return; // "AVF1"
      const frameId = dv.getUint32(4, true);
      const kind = dv.getUint8(8) as 0 | 1;
      try {
        const bitmap = await createImageBitmap(new Blob([buf.slice(12)], { type: "image/jpeg" }));
        this.h.onFrame({ frameId, kind, bitmap });
      } catch {
        /* corrupt frame: skip */
      }
    };
    this.ws = ws;
  }

  send(msg: Record<string, unknown>) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}
