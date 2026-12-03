import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from "@nestjs/common";
import { Observable } from "rxjs";
import { TenantContext } from "./tenant-context";

@Injectable()
export class TenantContextInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const user = request?.user;

    const tenantId: string | null =
      user?.role === "PLATFORM_SUPER_ADMIN" ? null : user?.tenantId || null;

    return new Observable((subscriber) => {
      TenantContext.run(
        {
          tenantId,
          userId: user?.id,
          role: user?.role,
          bypassTenantFilter: user?.role === "PLATFORM_SUPER_ADMIN",
        },
        () => {
          const subscription = next.handle().subscribe({
            next: (val) => subscriber.next(val),
            error: (err) => subscriber.error(err),
            complete: () => subscriber.complete(),
          });
          return () => subscription.unsubscribe();
        }
      );
    });
  }
}
