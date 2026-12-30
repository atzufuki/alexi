/**
 * Fields module for Alexi ORM
 *
 * This module exports all field types and related utilities.
 *
 * @module
 */

// Base field class and types
export { Field, FieldValidationError } from "./field.ts";
export type { FieldOptions, ValidationResult, Validator } from "./field.ts";

// Composite primary key field
export {
  CompositePrimaryKey,
  isCompositePrimaryKey,
  serializePrimaryKeyValue,
} from "./composite_pk.ts";

// Concrete field types
export {
  AutoField,
  BinaryField,
  BooleanField,
  CharField,
  DateField,
  DateTimeField,
  DecimalField,
  FileField,
  FloatField,
  ImageField,
  IntegerField,
  JSONField,
  TextField,
  UUIDField,
} from "./types.ts";

export type {
  CharFieldOptions,
  DateFieldOptions,
  DecimalFieldOptions,
  FileFieldOptions,
} from "./types.ts";

// Relation fields
export {
  ForeignKey,
  ManyToManyField,
  ManyToManyManager,
  OnDelete,
  OneToOneField,
  RelatedManager,
} from "./relations.ts";

export type {
  ForeignKeyOptions,
  LazyModelRef,
  ManyToManyFieldOptions,
  ManyToManyThroughInfo,
  ModelClass,
  RelatedQuerySetLike,
} from "./relations.ts";
