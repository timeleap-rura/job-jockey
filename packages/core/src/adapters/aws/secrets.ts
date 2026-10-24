import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { SecretStore } from "../../ports/index.ts";

export class AwsSecretStore implements SecretStore {
  private readonly client: SecretsManagerClient;

  constructor(client = new SecretsManagerClient({})) {
    this.client = client;
  }

  async exists(name: string) {
    try {
      const secret = await this.client.send(new DescribeSecretCommand({ SecretId: name }));
      // Secrets scheduled for deletion cannot be read.
      return secret.DeletedDate === undefined;
    } catch (e) {
      if (e instanceof ResourceNotFoundException) return false;
      throw e;
    }
  }

  async get(name: string) {
    const out = await this.client.send(new GetSecretValueCommand({ SecretId: name }));
    if (out.SecretString === undefined) throw new Error(`secret ${name} has no string value`);
    return out.SecretString;
  }
}
