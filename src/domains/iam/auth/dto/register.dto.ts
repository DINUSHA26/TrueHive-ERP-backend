import { IsEmail, IsNotEmpty, IsOptional, IsString, MinLength } from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class RegisterTenantDto {
  @ApiPropertyOptional({
    example: "humantec",
    description: "Strict closed workspace key: 'truehive' | 'humantec'",
  })
  @IsOptional()
  @IsString()
  workspaceSlug?: string;

  @ApiPropertyOptional({ example: "HumanTec" })
  @IsOptional()
  @IsString()
  businessName?: string;

  @ApiProperty({ example: "Kavindu Perera" })
  @IsString()
  @IsNotEmpty()
  ownerName!: string;

  @ApiProperty({ example: "admin@humantec.lk" })
  @IsEmail()
  email!: string;

  @ApiProperty({ example: "Secret@123" })
  @IsString()
  @MinLength(6)
  password!: string;

  @ApiPropertyOptional({ example: "0771234567" })
  @IsOptional()
  @IsString()
  phone?: string;

  @ApiPropertyOptional({ example: "Colombo" })
  @IsOptional()
  @IsString()
  city?: string;
}
