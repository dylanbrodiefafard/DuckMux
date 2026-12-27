"""Notifications to the page itself, with Web Push: no other service or app to set up.

A browser that you turn them on in gives the page an address at its maker's push service
(Google, Mozilla, Apple). The server sends there; the service worker shows it, also when the
page is closed. Messages are encrypted for that one browser (RFC 8291), so the push service
sees when something is sent and how long it is, not what it says. The server signs with a key
of its own (RFC 8292), made on first use and kept in the data folder with the addresses.
"""

import asyncio
import base64
import contextlib
import hashlib
import json
import logging
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

import aiohttp
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

import config

log = logging.getLogger("duckmux")

# Push services want a way to reach whoever runs the server (Apple insists). They'd see this,
# so it isn't filled in from anything that says who you are.
CONTACT = config.get("PUSH_CONTACT", "mailto:nobody@example.com")
MAX_DEVICES = 20
MAX_TEXT = 1000  # characters; a message has to fit in 4096 bytes


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def raw(key: ec.EllipticCurvePublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def derive(secret: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    return HKDF(hashes.SHA256(), length, salt, info).derive(secret)


def encrypt(message: bytes, p256dh: bytes, auth: bytes, key: ec.EllipticCurvePrivateKey | None = None, salt: bytes = b"") -> bytes:
    """aes128gcm for one browser (RFC 8291, 8188). The key and salt are new for every message."""
    key, salt = key or ec.generate_private_key(ec.SECP256R1()), salt or os.urandom(16)
    theirs, ours = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh), raw(key.public_key())
    secret = derive(key.exchange(ec.ECDH(), theirs), auth, b"WebPush: info\0" + p256dh + ours, 32)
    cipher = AESGCM(derive(secret, salt, b"Content-Encoding: aes128gcm\0", 16))
    nonce = derive(secret, salt, b"Content-Encoding: nonce\0", 12)
    return salt + (4096).to_bytes(4, "big") + bytes([len(ours)]) + ours + cipher.encrypt(nonce, message + b"\x02", None)


def authorization(key: ec.EllipticCurvePrivateKey, endpoint: str, now: float) -> str:
    """Says that this server sent it, to that push service, for the next 12 hours."""
    url = urlsplit(endpoint)
    claims = {"aud": f"{url.scheme}://{url.netloc}", "exp": int(now) + 12 * 3600, "sub": CONTACT}
    signed = ".".join(b64(json.dumps(part).encode()) for part in ({"typ": "JWT", "alg": "ES256"}, claims))
    r, s = decode_dss_signature(key.sign(signed.encode(), ec.ECDSA(hashes.SHA256())))
    return f"vapid t={signed}.{b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}, k={b64(raw(key.public_key()))}"


def checked(sub: object) -> dict:
    """A browser's PushSubscription, or ValueError."""
    try:
        endpoint, keys = str(sub["endpoint"]), sub["keys"]
        p256dh, auth = unb64(keys["p256dh"]), unb64(keys["auth"])
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh)
    except (KeyError, TypeError, AttributeError) as e:
        raise ValueError("not a subscription") from e
    url = urlsplit(endpoint)
    if url.scheme != "https" or not url.hostname or url.username or len(endpoint) > 2000 or len(auth) != 16:
        raise ValueError("not a subscription")
    return {"endpoint": endpoint, "p256dh": b64(p256dh), "auth": b64(auth)}


class Push:
    """The devices that get notifications, and sending to them."""

    def __init__(self, folder: Path):
        self.key_file, self.devices_file = folder / "push-key.pem", folder / "push-devices.json"
        self.devices: list[dict] = []
        self.key: ec.EllipticCurvePrivateKey | None = None
        self.error = ""
        try:
            folder.mkdir(parents=True, exist_ok=True)
            self.key = self._load_key()
            with contextlib.suppress(FileNotFoundError):
                self.devices = json.loads(self.devices_file.read_text())
        except (OSError, ValueError) as e:
            self.key, self.error = None, "the server has no data folder it can write to"
            log.warning("no notifications to the page: %s", e)

    def _load_key(self) -> ec.EllipticCurvePrivateKey:
        with contextlib.suppress(FileNotFoundError):
            return serialization.load_pem_private_key(self.key_file.read_bytes(), None)
        key = ec.generate_private_key(ec.SECP256R1())
        self._write(self.key_file, key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
        return key

    def _write(self, path: Path, data: bytes) -> None:
        tmp = path.with_suffix(".new")
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
            f.write(data)
        tmp.replace(path)

    def _save(self) -> None:
        self._write(self.devices_file, json.dumps(self.devices, indent=1).encode())

    @property
    def public_key(self) -> str:
        return b64(raw(self.key.public_key())) if self.key else ""

    def add(self, sub: object) -> dict:
        if not self.key:
            raise ValueError(self.error)
        device = checked(sub)
        if device not in self.devices:
            others = [d for d in self.devices if d["endpoint"] != device["endpoint"]]
            self.devices = [*others[-(MAX_DEVICES - 1):], device]
            self._save()
            log.info("notifications on for a device at %s (%d in all)", urlsplit(device["endpoint"]).hostname, len(self.devices))
        return device

    def remove(self, endpoint: str) -> None:
        left = [d for d in self.devices if d["endpoint"] != endpoint]
        if len(left) < len(self.devices):
            self.devices = left
            self._save()
            log.info("notifications off for a device at %s (%d left)", urlsplit(endpoint).hostname, len(left))

    async def send(self, http: aiohttp.ClientSession, message: dict, ttl: int = 12 * 3600, devices: list[dict] | None = None) -> int:
        """To every device, or these. How many push services took it.

        ttl: how long it's worth delivering to a phone that's off, in seconds. A newer message
        with the same "tag" replaces one that's still waiting there.
        """
        text = json.dumps({**message, "body": str(message.get("body", ""))[:MAX_TEXT]}, ensure_ascii=False).encode()
        topic = b64(hashlib.sha256(str(message.get("tag", "")).encode()).digest())[:32]
        done = await asyncio.gather(*(self._send(http, d, text, ttl, topic) for d in (self.devices if devices is None else devices)))
        return sum(done)

    async def _send(self, http: aiohttp.ClientSession, device: dict, text: bytes, ttl: int, topic: str) -> bool:
        endpoint = device["endpoint"]
        where = urlsplit(endpoint).hostname
        headers = {"Authorization": authorization(self.key, endpoint, time.time()), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
                   "TTL": str(ttl), "Urgency": "high", "Topic": topic}
        try:
            body = encrypt(text, unb64(device["p256dh"]), unb64(device["auth"]))
            async with http.post(endpoint, data=body, headers=headers, allow_redirects=False, timeout=aiohttp.ClientTimeout(total=10)) as r:
                if r.status in (404, 410):  # turned off in the browser, or the app is gone
                    self.remove(endpoint)
                elif r.status >= 300:
                    log.warning("%s refused a notification: %s %s", where, r.status, (await r.text())[:200])
                return r.status < 300
        except (aiohttp.ClientError, TimeoutError, OSError) as e:
            log.warning("%s: no notification sent: %r", where, e)
            return False
