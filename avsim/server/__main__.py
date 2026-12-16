"""Run the simulator gateway: .venv\\Scripts\\python -m avsim.server [--port 8090]"""
import argparse


def main():
    import uvicorn
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8090)
    a = ap.parse_args()
    uvicorn.run("avsim.server.app:app", host=a.host, port=a.port, log_level="warning", ws_max_size=1 << 20)


if __name__ == "__main__":
    main()
