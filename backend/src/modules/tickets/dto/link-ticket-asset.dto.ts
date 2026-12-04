import { IsOptional, IsString } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class LinkTicketAssetDto {
  @ApiPropertyOptional({ nullable: true, example: 'uuid-of-asset' })
  @IsOptional()
  @IsString()
  assetId?: string | null;
}
