export { inspectDocumentation } from "./documentation-status.js";
export type { DocumentationStatus } from "./documentation-status.js";
export { writeProjectConfiguration } from "./setup-service.js";
export type { SetupAnswers, SetupResult } from "./setup-service.js";
export { runOnboard } from "./onboard-service.js";
export type { OnboardOptions, OnboardDependencies, OnboardResult } from "./onboard-service.js";
export {
  AGENT_CLIENTS,
  installAgentIntegrations,
  inspectAgentIntegrations,
  parseAgentClients,
  resolveFactoryMcpCommand,
} from "./agent-integration.js";
export type { AgentClient, AgentClientInstall, AgentIntegrationOptions, AgentIntegrationResult } from "./agent-integration.js";
export { buildProviderProfiles, defaultModelForProvider } from "./provider-bootstrap.js";
export { mergeGitignore, detectVerificationCandidates, detectPreviewConfiguration, parseGitHubRemote } from "./project-detection.js";
export { writeLocalConfig, readLocalConfigOptional } from "./local-config-store.js";
