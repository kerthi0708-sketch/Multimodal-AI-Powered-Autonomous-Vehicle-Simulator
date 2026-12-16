import time, sys
mode, W, H, msaa = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
import metadrive.engine.core.engine_core as ec
_init = ec.init
ec.init = lambda *a, **k: _init(*a, **{**k, 'msaa_samples': msaa})
from panda3d.core import loadPrcFileData
_oc = ec.EngineCore.__init__
def init(self, *a, **k):
    loadPrcFileData('', f'multisamples {min(msaa, 8)}'); loadPrcFileData('', 'framebuffer-multisample ' + ('1' if msaa else '0')); _oc(self, *a, **k)
ec.EngineCore.__init__ = init
from metadrive.envs.metadrive_env import MetaDriveEnv
from metadrive.component.sensors.rgb_camera import RGBCamera
from metadrive.policy.idm_policy import IDMPolicy
import numpy as np, cv2
cfg = dict(map="SCS", traffic_density=0.15, num_scenarios=1, start_seed=5, agent_policy=IDMPolicy, log_level=50,
           decision_repeat=2, show_interface=False, show_logo=False, sensors=dict(rgb_camera=(RGBCamera, W, H)))
if mode == 'window': cfg.update(use_render=True, window_size=(1280, 720))
else: cfg.update(image_observation=True, norm_pixel=False, stack_size=1, use_render=False)
env = MetaDriveEnv(cfg)
if mode != 'window':  # don't let observation pipeline grab images; we grab ourselves
    pass
env.reset(); cam = env.engine.get_sensor('rgb_camera')
cam.track(env.agent.origin, [0, 0.8, 1.5], [0, 0, 0])   # mount once: rendered as part of the normal frame
t = time.perf_counter(); n = 0; tg = 0
while time.perf_counter() - t < 6:
    _, _, te, tr, _ = env.step([0, 0]); n += 1
    a = time.perf_counter(); img = cam.get_rgb_array_cpu(); tg += time.perf_counter() - a
    if te or tr: env.reset(); cam.track(env.agent.origin, [0, 0.8, 1.5], [0, 0, 0])
dt = time.perf_counter() - t
print(f'{mode} cam {W}x{H} msaa={msaa}: {n/dt:.1f} steps/s = camera fps ({n/dt*0.04:.2f}x real time), readback {tg/n*1000:.1f} ms, img {img.shape}')
cv2.imwrite(f'fast_{mode}.png', img[..., :3]); env.close()
