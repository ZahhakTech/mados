// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

type GenericValue = string | object | number | boolean | undefined | null;
export type IDataObject = { [key: string]: GenericValue | IDataObject | GenericValue[] | IDataObject[] };

export type INodeExecutionData = {
  json: IDataObject;
  pairedItem?: { item: number };
};

export interface INodePropertyOptions {
  name: string;
  value: string | number | boolean;
  description?: string;
  action?: string;
}

export interface INodeProperties {
  displayName: string;
  name: string;
  type: 'string' | 'number' | 'boolean' | 'options' | 'multiOptions' | 'collection' | 'json' | 'dateTime' | 'notice';
  default: string | number | boolean | string[] | Record<string, never>;
  description?: string;
  hint?: string;
  placeholder?: string;
  required?: boolean;
  noDataExpression?: boolean;
  options?: (INodePropertyOptions | INodeProperties)[];
  displayOptions?: { show?: { [parameter: string]: (string | number | boolean)[] }; hide?: { [parameter: string]: (string | number | boolean)[] } };
  typeOptions?: { password?: boolean; rows?: number; minValue?: number; maxValue?: number; loadOptionsMethod?: string; loadOptionsDependsOn?: string[] };
}

export interface ICredentialType {
  name: string;
  displayName: string;
  documentationUrl?: string;
  icon?: `file:${string}.svg`;
  properties: INodeProperties[];
}

export type IWebhookDescription = {
  name: 'default';
  httpMethod: 'POST';
  responseMode: 'onReceived';
  path: string;
};

export interface INodeTypeDescription {
  displayName: string;
  name: string;
  icon: `file:${string}.svg`;
  group: ('transform' | 'trigger')[];
  version: number;
  subtitle?: string;
  description: string;
  defaults: { name: string };
  inputs: 'main'[];
  outputs: 'main'[];
  usableAsTool?: true;
  credentials: { name: string; required: boolean; testedBy?: string }[];
  webhooks?: IWebhookDescription[];
  properties: INodeProperties[];
}

export interface IHttpRequestOptions {
  url: string;
  method: 'GET' | 'POST';
  headers: { [name: string]: string };
  body?: string;
  json?: boolean;
  returnFullResponse: true;
  ignoreHttpStatusErrors: true;
  encoding?: 'text';
}

export interface IN8nHttpFullResponse {
  body: unknown;
  headers: IDataObject;
  statusCode: number;
}

interface Helpers {
  httpRequest(options: IHttpRequestOptions): Promise<IN8nHttpFullResponse>;
}

interface FunctionsBase {
  getCredentials(type: string): Promise<IDataObject>;
  getNode(): { id: string; name: string };
  getWorkflow(): { id?: string };
  getInstanceId(): string;
  helpers: Helpers;
}

export interface IExecuteFunctions extends FunctionsBase {
  getInputData(): unknown[];
  getNodeParameter(name: string, itemIndex: number, fallback?: unknown): unknown;
  getExecutionId(): string;
  getTimezone(): string;
  getWorkflowDataProxy(itemIndex: number): {
    $thisRunIndex: number;
    $execution?: { customData?: { get(key: string): string | undefined; set(key: string, value: string): void } };
  };
  continueOnFail(): boolean;
}

export interface ILoadOptionsFunctions extends FunctionsBase {
  getCurrentNodeParameter(name: string): unknown;
}

export interface IHookFunctions extends FunctionsBase {
  getNodeParameter(name: string, fallback?: unknown): unknown;
  getNodeWebhookUrl(name: 'default'): string | undefined;
  getWorkflowStaticData(type: 'node'): IDataObject;
}

export interface IWebhookFunctions extends FunctionsBase {
  getNodeParameter(name: string, fallback?: unknown): unknown;
  getWorkflowStaticData(type: 'node'): IDataObject;
  getRequestObject(): { headers: { [name: string]: string | string[] | undefined }; rawBody?: Buffer; body: unknown };
  getResponseObject(): { status(code: number): { json(body: unknown): void } };
}

export interface ICredentialTestFunctions {
  helpers: { request(options: object): Promise<unknown> };
}

export interface ICredentialsDecrypted {
  data?: IDataObject;
}

export interface INodeCredentialTestResult {
  status: 'OK' | 'Error';
  message: string;
}

export interface IWebhookResponseData {
  workflowData?: INodeExecutionData[][];
  noWebhookResponse?: boolean;
}

export interface INodeType {
  description: INodeTypeDescription;
  methods?: {
    loadOptions?: { [name: string]: (this: ILoadOptionsFunctions) => Promise<INodePropertyOptions[]> };
    credentialTest?: { [name: string]: (this: ICredentialTestFunctions, credential: ICredentialsDecrypted) => Promise<INodeCredentialTestResult> };
  };
  webhookMethods?: { default: { checkExists(this: IHookFunctions): Promise<boolean>; create(this: IHookFunctions): Promise<boolean>; delete(this: IHookFunctions): Promise<boolean> } };
  execute?(this: IExecuteFunctions): Promise<INodeExecutionData[][]>;
  webhook?(this: IWebhookFunctions): Promise<IWebhookResponseData>;
}
