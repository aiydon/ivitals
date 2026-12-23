#!/usr/bin/env python3
"""Enable WinRM/PowerShell remoting on a Windows host with SMB admin rights.

Use this when a Windows host has SMB 445 + Administrator credentials but
WinRM (5985) is closed. It uploads a small PowerShell script through the
admin share, runs it as a temporary service (SYSTEM), and then verifies that
TCP 5985 opens. Run with the project's `.winrm-venv` (impacket installed):

  .winrm-venv/bin/python scripts/windows/bootstrap_winrm.py \
      --host 10.16.0.10 --user Administrator \
      --password-file ~/.config/ivitals/winrm/alias.pw

No credentials are accepted on the command line or written to disk.
"""
from __future__ import annotations

import argparse
import io
import os
import random
import socket
import string
import sys
import time

try:
    from impacket.dcerpc.v5 import scmr, transport
    from impacket.smbconnection import SMBConnection
except ImportError:
    sys.exit("impacket is required; run: make winrm-install")


def read_password(path: str) -> str:
    with open(os.path.expanduser(path), "r", encoding="utf-8") as fh:
        return fh.read().rstrip("\r\n")


def upload(conn: SMBConnection, share: str, path: str, data: bytes) -> None:
    state = {"offset": 0}

    def callback(write_size: int) -> bytes:
        chunk = data[state["offset"] : state["offset"] + write_size]
        state["offset"] += len(chunk)
        return chunk

    conn.putFile(share, path, callback)


def wait_port(host: str, port: int, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection((host, port), timeout=2):
                return True
        except OSError:
            time.sleep(1)
    return False


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", required=True)
    parser.add_argument("--password-file", required=True)
    parser.add_argument("--port", type=int, default=445)
    parser.add_argument("--timeout", type=int, default=35)
    args = parser.parse_args()

    password = read_password(args.password_file)
    host = args.host
    tag = "".join(random.choices(string.ascii_lowercase + string.digits, k=8))
    service = f"IVWINRM{tag}"
    bat_path = rf"Windows\\Temp\\ivitals_winrm_{tag}.bat"
    ps1_path = rf"Windows\\Temp\\ivitals_winrm_{tag}.ps1"
    log_path = rf"Windows\\Temp\\ivitals_winrm_{tag}.log"

    ps1 = (
        "Enable-PSRemoting -Force -SkipNetworkProfileCheck\r\n"
        "New-NetFirewallRule -Name 'ivitals-winrm-5985' "
        "-DisplayName 'ivitals WinRM 5985' -Direction Inbound -Protocol TCP "
        "-LocalPort 5985 -Action Allow -Profile Any -ErrorAction SilentlyContinue | Out-Null\r\n"
    )
    bat = (
        "@echo off\r\n"
        f"powershell -NoProfile -ExecutionPolicy Bypass -File C:\\{ps1_path} "
        f"> C:\\{log_path} 2>&1\r\n"
    )

    try:
        conn = SMBConnection(host, host, sess_port=args.port, timeout=12)
        conn.login(args.user, password)
        upload(conn, "C$", bat_path, bat.encode("ascii"))
        upload(conn, "C$", ps1_path, ps1.encode("ascii"))
        print(f"[+] uploaded bootstrap scripts to {host}")
        conn.close()
    except Exception as exc:
        sys.exit(f"[-] SMB setup failed: {type(exc).__name__}: {exc}")

    rpctransport = transport.DCERPCTransportFactory(rf"ncacn_np:{host}[\pipe\svcctl]")
    rpctransport.setRemoteHost(host)
    rpctransport.set_dport(args.port)
    rpctransport.set_credentials(args.user, password, "", "", "")
    dce = rpctransport.get_dce_rpc()
    service_handle = None
    try:
        dce.connect()
        dce.bind(scmr.MSRPC_UUID_SCMR)
        manager = scmr.hROpenSCManagerW(dce)["lpScHandle"]
        try:
            service_handle = scmr.hRCreateServiceW(
                dce,
                manager,
                service + "\x00",
                service + "\x00",
                lpBinaryPathName=rf"C:\Windows\System32\cmd.exe /c C:\{bat_path}" + "\x00",
            )["lpServiceHandle"]
            print(f"[+] created temporary service {service}")
        except Exception as exc:
            print(f"[!] createService failed: {exc}")
        if service_handle is not None:
            try:
                scmr.hRStartServiceW(dce, service_handle)
            except Exception as exc:
                # cmd.exe is not a real Windows service; SCM often reports a
                # start timeout even though the batch file is running.
                print(f"[!] start service returned (normal for cmd.exe): {exc}")
        open_ok = wait_port(host, 5985, args.timeout)
        print(f"[+] WinRM port 5985: {'OPEN' if open_ok else 'not open yet'}")
        if service_handle is not None:
            try:
                scmr.hRDeleteService(dce, service_handle)
                print(f"[+] removed temporary service {service}")
            except Exception as exc:
                print(f"[!] delete service failed: {exc}")
            scmr.hRCloseServiceHandle(dce, service_handle)
        scmr.hRCloseServiceHandle(dce, manager)
        dce.disconnect()
    except Exception as exc:
        sys.exit(f"[-] service bootstrap failed: {type(exc).__name__}: {exc}")

    try:
        conn = SMBConnection(host, host, sess_port=args.port, timeout=8)
        conn.login(args.user, password)
        buf = io.BytesIO()
        conn.getFile("C$", log_path, buf.write)
        print("[+] bootstrap log:\n" + buf.getvalue().decode("utf-8", "replace")[:1200])
        conn.close()
    except Exception:
        pass


if __name__ == "__main__":
    main()
