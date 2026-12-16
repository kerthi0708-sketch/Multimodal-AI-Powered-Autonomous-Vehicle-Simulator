import time, sys
from metadrive.envs.metadrive_env import MetaDriveEnv
from metadrive.component.sensors.rgb_camera import RGBCamera
from metadrive.policy.idm_policy import IDMPolicy
def run(label, **kw):
    cfg = dict(map="SCS", traffic_density=0.15, num_scenarios=1, start_seed=5, agent_policy=IDMPolicy, log_level=50)
    cfg.update(kw); env = MetaDriveEnv(cfg); env.reset()
    t = time.perf_counter(); n = 0
    while time.perf_counter() - t < 6:
        _, _, te, tr, _ = env.step([0, 0]); n += 1
        if te or tr: env.reset()
    dt = time.perf_counter() - t; dr = env.config['decision_repeat']
    print(f'{label}: {n/dt:.1f} steps/s, decision_repeat={dr} -> {n/dt*dr*0.02:.2f}x real time'); env.close()
run('physics only, dr=5')
run('physics only, dr=2', decision_repeat=2)
run('camera 800x450, dr=2', decision_repeat=2, image_observation=True, norm_pixel=False, stack_size=1, sensors=dict(rgb_camera=(RGBCamera, 800, 450)))
run('camera 640x360, dr=2', decision_repeat=2, image_observation=True, norm_pixel=False, stack_size=1, sensors=dict(rgb_camera=(RGBCamera, 640, 360)))
