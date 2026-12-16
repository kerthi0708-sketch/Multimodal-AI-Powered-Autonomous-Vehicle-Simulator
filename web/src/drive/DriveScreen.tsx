import { Pedals, Speedometer, SteeringWheel } from "../hud/Cluster";
import Minimap from "../hud/Minimap";
import { AlertStack, EventToast, ModeBadge, PerceptionCard } from "../hud/Status";
import { EndOverlay, Help, PauseMenu } from "../screens/Overlays";
import { useApp } from "../store";
import Viewport from "./Viewport";

interface Props {
  title: string;
  onResume: () => void;
  onRestart: () => void;
  onMenu: () => void;
}

export default function DriveScreen({ title, onResume, onRestart, onMenu }: Props) {
  const hud = useApp((s) => s.hud);
  const paused = useApp((s) => s.paused);
  const help = useApp((s) => s.help);
  const hasState = useApp((s) => s.state !== null);
  return (
    <div className="drive">
      <Viewport />
      <div className="vignette" />
      {hud !== "off" && hasState && (
        <>
          <div className="hud-tl"><ModeBadge title={title} /></div>
          <div className="hud-tc"><AlertStack /></div>
          <div className="hud-tr">
            <PerceptionCard />
            {hud === "full" && <Minimap />}
          </div>
          <div className="hud-bottom">
            <div className="hud-bl"><SteeringWheel /></div>
            <div className="hud-bc"><Speedometer /></div>
            <div className="hud-br"><Pedals /></div>
          </div>
          <EventToast />
        </>
      )}
      {help && !paused && <div className="help-float"><Help /></div>}
      {paused && <PauseMenu onResume={onResume} onRestart={onRestart} onMenu={onMenu} />}
      <EndOverlay onRestart={onRestart} onMenu={onMenu} />
    </div>
  );
}
