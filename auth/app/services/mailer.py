"""Outgoing email over SMTP (Mailpit in dev). The standard library client, run in a thread."""

import asyncio
import smtplib
from dataclasses import dataclass
from email.message import EmailMessage
from typing import Protocol
from urllib.parse import urlparse

from app.core.config import settings


@dataclass(frozen=True)
class Mail:
    to: str
    subject: str
    text: str


class Mailer(Protocol):
    async def send(self, mail: Mail) -> None: ...


class SmtpMailer:
    def __init__(self, url: str, sender: str) -> None:
        parsed = urlparse(url)
        self.host = parsed.hostname or "localhost"
        self.port = parsed.port or 25
        self.tls = parsed.scheme == "smtps"
        self.username = parsed.username
        self.password = parsed.password
        self.sender = sender

    def _send(self, mail: Mail) -> None:
        message = EmailMessage()
        message["From"] = self.sender
        message["To"] = mail.to
        # Subjects can contain user-chosen names; never let one span header lines.
        message["Subject"] = " ".join(mail.subject.split())[:200]
        message.set_content(mail.text)
        smtp_class = smtplib.SMTP_SSL if self.tls else smtplib.SMTP
        with smtp_class(self.host, self.port, timeout=10) as smtp:
            if self.username and self.password:
                smtp.login(self.username, self.password)
            smtp.send_message(message)

    async def send(self, mail: Mail) -> None:
        await asyncio.to_thread(self._send, mail)


_mailer: Mailer | None = None


def get_mailer() -> Mailer:
    global _mailer
    if _mailer is None:
        _mailer = SmtpMailer(settings.smtp_url, settings.mail_from)
    return _mailer


def set_mailer(mailer: Mailer | None) -> None:
    """Tests swap in a recording mailer."""
    global _mailer
    _mailer = mailer
