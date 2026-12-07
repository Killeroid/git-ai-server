output "public_ip" {
  description = "Public IP address of the firewall (added to the API server authorized ranges)."
  value       = azurerm_public_ip.data.ip_address
}
