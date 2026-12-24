from uuid import UUID

from pydantic import Field

from app.models.enums import MembershipRole
from app.schemas.common import APIModel


class EnterpriseCreate(APIModel):
    start_as_hr: bool = False
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=2000)


class EnterpriseResolveRequest(APIModel):
    code: str = Field(min_length=1, max_length=64)


class EnterpriseView(APIModel):
    can_manage_team: bool = False
    id: UUID
    name: str
    code: str
    description: str
    is_verified: bool
    role: MembershipRole
    department_id: UUID | None = None
    department_name: str | None = None


class JoinPreview(APIModel):
    name: str
    role: MembershipRole
    department_name: str | None


class EnterpriseEnrollment(EnterpriseView):
    identity_key: str | None = Field(default=None, repr=False)


class EnterpriseStaffMember(APIModel):
    user_id: UUID
    display_name: str
    role: MembershipRole
    department_id: UUID | None = None
    department_name: str | None = None
