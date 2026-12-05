import time
import urllib.error
import urllib.request


ENDPOINTS = ("https://login.live.com/", "https://api.minecraftservices.com/")


def endpoint_available(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return 200 <= response.status < 400
    except urllib.error.HTTPError as error:
        try:
            return error.code in (401, 403, 404)
        finally:
            error.close()
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def wait_for_network(timeout: int = 180, interval: int = 3) -> None:
    deadline = time.monotonic() + timeout
    print("Waiting for Minecraft authentication services.", flush=True)
    while True:
        unavailable = [url for url in ENDPOINTS if not endpoint_available(url)]
        if not unavailable:
            print("Minecraft authentication services are reachable.", flush=True)
            return
        if time.monotonic() >= deadline:
            raise RuntimeError(f"Minecraft authentication services are unavailable: {', '.join(unavailable)}")
        time.sleep(interval)
