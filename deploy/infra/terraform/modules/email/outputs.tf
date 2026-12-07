output "sender_domain" {
  description = "Azure-managed sender domain (DoNotReply@<this> is the EMAIL_FROM address)."
  value       = azurerm_email_communication_service_domain.managed.mail_from_sender_domain
}
