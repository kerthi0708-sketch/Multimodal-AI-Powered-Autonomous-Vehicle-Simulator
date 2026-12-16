import time, sys
import metadrive.engine.core.engine_core as ec
_init = ec.init; ec.init = lambda *a, **k: _init(*a, **{**k, 'msaa_samples': int(sys.argv[2])})
from panda3d.core import loadPrcFileData
_oc = ec.EngineCore.__init__
def init(self, *a, **k):
    loadPrcFileData('', 'multisamples 0'); loadPrcFileData('', 'framebuffer-multisample 0'); _oc(self, *a, **k)
ec.EngineCore.__init__ = init
from metadrive.envs.metadrive_env import MetaDriveEnv
from metadrive.component.sensors.rgb_camera import RGBCamera
from metadrive.policy.idm_policy import IDMPolicy
import cv2, numpy as np
two = sys.argv[1] == '2'
sensors = dict(rgb_camera=(RGBCamera, 960, 540))
if two: sensors['chase_camera'] = (RGBCamera, 960, 540)
cfg = dict(map="SCS", traffic_density=0.15, num_scenarios=1, start_seed=5, agent_policy=IDMPolicy, log_level=50,
           decision_repeat=2, show_interface=False, show_logo=False, sensors=sensors,
           image_observation=True, norm_pixel=False, stack_size=1)
from metadrive.obs.state_obs import LidarStateObservation
class Env(MetaDriveEnv):
    def get_single_observation(self):
        return LidarStateObservation(self.config)
env = Env(cfg)
env.reset()
cam = env.engine.get_sensor('rgb_camera'); cam.track(env.agent.origin, [0, 0.8, 1.5], [0, 0, 0])
if two: ch = env.engine.get_sensor('chase_camera'); ch.track(env.agent.origin, [0, -8, 3.2], [0, -12, 0])
t = time.perf_counter(); n = 0
while time.perf_counter() - t < 6:
    _, _, te, tr, _ = env.step([0, 0]); n += 1
    img = cam.get_rgb_array_cpu()
    if two: img2 = ch.get_rgb_array_cpu()
    if te or tr: break
dt = time.perf_counter() - t
print(f'offscreen, no image_observation, cameras={sys.argv[1]} msaa={sys.argv[2]}: {n/dt:.1f} fps ({n/dt*0.04:.2f}x real time)')
cv2.imwrite('fast2_fpv.png', img)
if two: cv2.imwrite('fast2_chase.png', img2)
env.close()
