"""Run the simulator gateway: .venv\\Scripts\\python -m avsim.server [--port 8090] [--ssl-cert c.pem --ssl-key k.pem]"""
import argparse


def main():
    import uvicorn
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--ssl-cert", default=None, help="PEM certificate: serve HTTPS (needed for camera/mic from other PCs)")
    ap.add_argument("--ssl-key", default=None, help="PEM private key for --ssl-cert")
    a = ap.parse_args()
    ssl = {"ssl_certfile": a.ssl_cert, "ssl_keyfile": a.ssl_key} if a.ssl_cert else {}
    uvicorn.run("avsim.server.app:app", host=a.host, port=a.port, log_level="warning", ws_max_size=1 << 20, **ssl)


if __name__ == "__main__":
    main()
