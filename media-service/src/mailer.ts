// Outgoing email. SMTP via nodemailer (Mailpit in dev, a provider's SMTP relay later).
import nodemailer from 'nodemailer'

export interface Mail {
  to: string
  subject: string
  text: string
}

export interface Mailer {
  send(mail: Mail): Promise<void>
}

export function createSmtpMailer(url: string, from: string): Mailer {
  const transport = nodemailer.createTransport(url)
  return {
    async send({ to, subject, text }) {
      // Subjects contain user-chosen titles; never let one break into extra header lines.
      await transport.sendMail({ from, to, subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 200), text })
    },
  }
}
