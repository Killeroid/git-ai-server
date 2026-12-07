// Azure Communication Services Email with an Azure-managed domain, linked to a Communication Services resource (09 section 10 G35).
// SMTP credentials come from an Entra app registration, a manual step (deploy/infra/README.md).
param env string
param nameSuffix string
param tags object

var dataLocation = 'Europe'

resource emailService 'Microsoft.Communication/emailServices@2023-04-01' = {
  name: 'email-gitai-${env}-${nameSuffix}'
  location: 'global'
  tags: tags
  properties: { dataLocation: dataLocation }
}

resource domain 'Microsoft.Communication/emailServices/domains@2023-04-01' = {
  parent: emailService
  name: 'AzureManagedDomain'
  location: 'global'
  tags: tags
  properties: { domainManagement: 'AzureManaged' }
}

resource communication 'Microsoft.Communication/communicationServices@2023-04-01' = {
  name: 'acs-gitai-${env}-${nameSuffix}'
  location: 'global'
  tags: tags
  properties: { dataLocation: dataLocation, linkedDomains: [domain.id] }
}

output senderDomain string = domain.properties.mailFromSenderDomain
