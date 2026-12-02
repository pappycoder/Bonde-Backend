import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsIn,
  IsOptional,
} from 'class-validator';
import { jobKinds, type JobKind } from './queue-jobs.service.js';

export class SeedJobsDto {
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(jobKinds.length)
  @ArrayUnique()
  @IsIn([...jobKinds], { each: true })
  kinds?: JobKind[];
}
