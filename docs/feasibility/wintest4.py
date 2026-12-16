import time, sys
msaa = int(sys.argv[1]); grab = int(sys.argv[2])
import simplepbr
_orig = simplepbr.init
def patched(*a, **k):
    k['msaa_samples'] = msaa; return _orig(*a, **k)
simplepbr.init = patched
import metadrive.engine.core.engine_core as ec
ec.init = patched
from panda3d.core import loadPrcFileData
from metadrive.envs.metadrive_env import MetaDriveEnv
from metadrive.component.sensors.rgb_camera import RGBCamera
from metadrive.policy.idm_policy import IDMPolicy
_oc = ec.EngineCore.__init__
def init(self, *a, **k):
    loadPrcFileData('', f'multisamples {min(msaa,8)}'); loadPrcFileData('', 'framebuffer-multisample ' + ('1' if msaa else '0')); _oc(self, *a, **k)
ec.EngineCore.__init__ = init
cfg = dict(map="SCS", traffic_density=0.15, num_scenarios=1, start_seed=5, agent_policy=IDMPolicy, log_level=50,
           use_render=True, window_size=(1280, 720), decision_repeat=2, show_interface=False, show_logo=False,
           sensors=dict(rgb_camera=(RGBCamera, 640, 360)))
env = MetaDriveEnv(cfg); env.reset(); cam = env.engine.get_sensor('rgb_camera')
t = time.perf_counter(); n = g = 0
while time.perf_counter() - t < 5:
    _, _, te, tr, _ = env.step([0, 0]); n += 1
    if grab and n % grab == 0:
        img = cam.perceive(to_float=False, new_parent_node=env.agent.origin, position=[0, 0.8, 1.5], hpr=[0, 0, 0]); g += 1
    if te or tr: env.reset()
dt = time.perf_counter() - t
print(f'window msaa={msaa} grab_every={grab}: {n/dt:.1f} steps/s ({n/dt*0.04:.2f}x real time), camera {g/dt:.1f} fps')
if grab: import cv2; cv2.imwrite(f'grab_msaa{msaa}.png', img[..., -1] if img.ndim == 4 else img)
env.close()
