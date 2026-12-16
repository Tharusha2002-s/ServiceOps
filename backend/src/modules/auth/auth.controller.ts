import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { AuthService, parseDurationToMs } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { ForgotPasswordDto, ResetPasswordDto, VerifyResetCodeDto } from './dto/password-reset.dto';
import { Public } from '@/common/decorators/public.decorator';
import { CurrentUser } from '@/common/decorators/current-user.decorator';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';

@ApiTags('Authentication')
@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  private getRefreshCookieMaxAgeMs(): number {
    const raw = this.configService.get<string>('jwt.refreshExpiresIn') || '7d';
    return parseDurationToMs(raw, 7 * 24 * 60 * 60 * 1000);
  }

  private isSecureCookieRequest(req?: Request): boolean {
    if (process.env.COOKIE_SECURE === 'true') return true;
    if (process.env.COOKIE_SECURE === 'false') return false;
    const forwardedProto = req?.headers?.['x-forwarded-proto'];
    const proto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
    return Boolean(req?.secure || proto?.split(',')[0]?.trim().toLowerCase() === 'https');
  }

  private setRefreshTokenCookie(res: Response, token: string, req?: Request) {
    res.cookie('refreshToken', token, {
      httpOnly: true,
      secure: this.isSecureCookieRequest(req),
      sameSite: 'lax',
      path: '/api/v1/auth',
      maxAge: this.getRefreshCookieMaxAgeMs(),
    });
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Enterprise User Login' })
  @ApiResponse({ status: 200, description: 'Login successful, returns access token and profile' })
  @ApiResponse({ status: 401, description: 'Invalid credentials or account locked' })
  async login(
    @Body() loginDto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.authService.validateUser(loginDto.email, loginDto.password);
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const tokens = await this.authService.login(user, ipAddress, userAgent);

    // Set secure HttpOnly cookie for Refresh Token
    this.setRefreshTokenCookie(res, tokens.refreshToken, req);

    return {
      statusCode: HttpStatus.OK,
      message: 'Login successful',
      data: {
        accessToken: tokens.accessToken,
        user: tokens.user,
      },
    };
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate Refresh Token & Issue New Access Token' })
  @ApiResponse({ status: 200, description: 'Token refreshed successfully' })
  @ApiResponse({ status: 401, description: 'Invalid, revoked, or expired refresh token' })
  async refresh(
    @Body() body: RefreshTokenDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Read from HttpOnly cookie first, fallback to request body
    const rawToken = req.cookies?.refreshToken || body.refreshToken;
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const result = await this.authService.refreshTokens(rawToken, ipAddress, userAgent);

    // Rotate the cookie with new cryptographic refresh token
    this.setRefreshTokenCookie(res, result.refreshToken, req);

    return {
      statusCode: HttpStatus.OK,
      message: 'Token rotated successfully',
      data: {
        accessToken: result.accessToken,
        user: result.user,
      },
    };
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke active refresh token session and clear cookies' })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const rawToken = req.cookies?.refreshToken || req.body?.refreshToken;
    if (rawToken) {
      await this.authService.logout(rawToken);
    }
    res.clearCookie('refreshToken', {
      path: '/api/v1/auth',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.isSecureCookieRequest(req),
    });
    return {
      statusCode: HttpStatus.OK,
      message: 'Logged out successfully',
    };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current authenticated user profile and granted permissions' })
  async getProfile(@CurrentUser() user: any) {
    return {
      statusCode: HttpStatus.OK,
      data: user,
    };
  }

  @Public()
  @Post('register')
  @ApiOperation({ summary: 'Employee self-registration (strictly enforces EMPLOYEE role per BR-001)' })
  @ApiResponse({ status: 201, description: 'Account created with default Employee role' })
  @ApiResponse({ status: 409, description: 'Email already registered' })
  async register(@Body() registerDto: RegisterDto) {
    const user = await this.authService.register(registerDto);
    return {
      statusCode: HttpStatus.CREATED,
      message: user.message,
      data: user,
    };
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request single-use password reset token (anti-enumeration safe)' })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    const result = await this.authService.requestPasswordReset(dto.email);
    return {
      statusCode: HttpStatus.OK,
      ...result,
    };
  }

  @Public()
  @Post('verify-reset-code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Validate 6-digit password reset verification code' })
  @ApiResponse({ status: 200, description: 'Code is valid and unconsumed' })
  @ApiResponse({ status: 400, description: 'Invalid or expired verification code' })
  async verifyResetCode(@Body() dto: VerifyResetCodeDto) {
    const result = await this.authService.verifyResetCode(dto.code, dto.email);
    return {
      statusCode: HttpStatus.OK,
      ...result,
    };
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset user password using cryptographic single-use token' })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    const result = await this.authService.resetPassword(dto);
    return {
      statusCode: HttpStatus.OK,
      ...result,
    };
  }
}

