// Bird's-eye situational view in the ego frame: map lanes, planned path, FUSED objects, LiDAR returns.
import { useApp } from "../store";
import { ZONE_COLOR } from "../drive/Viewport";

const W = 200, H = 250, PX = 3.2; // pixels per metre
const EGO_Y = H - 40;

const toSvg = ([x, y]: number[]) => [W / 2 - y * PX, EGO_Y - x * PX];
const line = (pts: number[][]) => pts.map((p, i) => `${i ? "L" : "M"}${toSvg(p).join(" ")}`).join(" ");

export default function Minimap() {
  const st = useApp((s) => s.state);
  if (!st || !st.overlay?.lanes) return null;
  const ov = st.overlay;
  const objs = st.scene?.objects ?? [];
  const pts = st.scene?.lidar_points ?? [];
  return (
    <div className="minimap glass">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H}>
        <defs>
          <clipPath id="mm"><rect width={W} height={H} rx="10" /></clipPath>
        </defs>
        <g clipPath="url(#mm)">
          {ov.lanes.map((l) => (
            <g key={l.index}>
              {l.is_ego && (
                <path d={line([...l.left_ego, ...[...l.right_ego].reverse()]) + " Z"} className="mm-ego-lane" />
              )}
              <path d={line(l.left_ego)} className={l.is_ego ? "mm-lane ego" : "mm-lane"} />
              <path d={line(l.right_ego)} className={l.is_ego ? "mm-lane ego" : "mm-lane"} />
            </g>
          ))}
          {ov.path_ego.length > 1 && <path d={line(ov.path_ego)} className={`mm-path ${st.mode === "autopilot" ? "ap" : ""}`} />}
          {pts.map((p, i) => {
            const [u, v] = toSvg(p);
            return <circle key={i} cx={u} cy={v} r={1.3} className="mm-lidar" />;
          })}
          {objs.filter((o) => o.x != null && o.y != null).map((o) => {
            const centre = o.category === "VRU" ? 0 : Math.sign(o.x!) * 2.2; // near face -> body centre
            const [u, v] = toSvg([o.x! + centre, o.y!]);
            const w = (o.category === "VRU" ? 0.8 : 1.8) * PX, h = (o.category === "VRU" ? 0.8 : 4.4) * PX;
            return (
              <rect key={o.id} x={u - w / 2} y={v - h / 2} width={w} height={h} rx={1.5}
                fill={ZONE_COLOR[o.zone]} fillOpacity={o.source === "lidar" ? 0.35 : 0.85}
                stroke={o.id === st.scene?.lead_id ? "#fff" : "none"} strokeWidth={1.2} />
            );
          })}
          <rect x={W / 2 - 0.95 * PX} y={EGO_Y - 2.2 * PX} width={1.9 * PX} height={4.4 * PX} rx={2} className="mm-ego" />
        </g>
      </svg>
      <div className="mm-legend">
        <span><i style={{ background: ZONE_COLOR.IN_PATH }} />In path</span>
        <span><i style={{ background: ZONE_COLOR.EGO_LANE }} />Ego lane</span>
        <span><i style={{ background: ZONE_COLOR.ADJACENT_LEFT }} />Adjacent</span>
      </div>
    </div>
  );
}
