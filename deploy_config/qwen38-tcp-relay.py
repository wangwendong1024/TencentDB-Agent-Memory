#!/usr/bin/env python3
"""Loopback-only TCP relay for Docker Desktop to reach the LAN Qwen service."""

import argparse
import signal
import socket
import sys
import threading
from typing import Optional, Tuple


BUFFER_SIZE = 64 * 1024


def copy_stream(source: socket.socket, destination: socket.socket) -> None:
    try:
        while True:
            chunk = source.recv(BUFFER_SIZE)
            if not chunk:
                break
            destination.sendall(chunk)
    except OSError:
        pass
    finally:
        try:
            destination.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def handle_client(
    client: socket.socket,
    target: Tuple[str, int],
    connect_timeout: float,
) -> None:
    with client:
        try:
            upstream = socket.create_connection(target, timeout=connect_timeout)
        except OSError as error:
            print(
                f"relay upstream connection failed: {type(error).__name__}",
                file=sys.stderr,
                flush=True,
            )
            return

        with upstream:
            client.settimeout(None)
            upstream.settimeout(None)
            request_thread = threading.Thread(
                target=copy_stream,
                args=(client, upstream),
                daemon=True,
            )
            request_thread.start()
            copy_stream(upstream, client)
            request_thread.join(timeout=5)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--listen-host", default="127.0.0.1")
    parser.add_argument("--listen-port", type=int, default=18080)
    parser.add_argument("--target-host", required=True)
    parser.add_argument("--target-port", type=int, required=True)
    parser.add_argument("--connect-timeout", type=float, default=10.0)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    target = (args.target_host, args.target_port)
    listener: Optional[socket.socket] = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind((args.listen_host, args.listen_port))
    listener.listen(128)

    def stop(_signum: int, _frame: object) -> None:
        nonlocal listener
        if listener is not None:
            listener.close()
            listener = None

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(
        f"relay ready {args.listen_host}:{args.listen_port} -> "
        f"{args.target_host}:{args.target_port}",
        flush=True,
    )

    while listener is not None:
        try:
            client, _address = listener.accept()
        except OSError:
            if listener is None:
                break
            raise
        threading.Thread(
            target=handle_client,
            args=(client, target, args.connect_timeout),
            daemon=True,
        ).start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
