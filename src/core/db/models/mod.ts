/**
 * Models module for Alexi ORM
 *
 * This module exports the Model base class and Manager.
 *
 * @module
 */

// Model base class and types
export { isAbstractModel, Model, ModelRegistry } from "./model.ts";
export type {
  IncomingForeignKeyDef,
  IndexDefinition,
  ModelData,
  ModelMeta,
  ModelOperationOptions,
  PartialModelData,
  ReverseManyToManyDef,
  ReverseRelationDef,
} from "./model.ts";
export { Collector, ProtectedError } from "./collector.ts";
export type { CollectorDeleteResult } from "./collector.ts";
export { RelatedManager } from "../fields/relations.ts";
export { Field } from "../fields/field.ts";

// Manager class and exceptions
export { DoesNotExist, Manager, MultipleObjectsReturned } from "./manager.ts";
