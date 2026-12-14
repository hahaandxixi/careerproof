from fastapi import APIRouter, Depends
from pydantic import ConfigDict, Field, StrictBool
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import APIModel, ApiResponse, success
from app.services.product_assistant import answer_product_question

router = APIRouter()


class ProductQuestion(APIModel):
    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=1, max_length=500)
    external_ai_consent: StrictBool


class ProductAnswer(APIModel):
    answer: str


@router.post("/answer", response_model=ApiResponse[ProductAnswer])
async def answer(
    payload: ProductQuestion,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[ProductAnswer]:
    text = await answer_product_question(
        session, current_user.id, payload.question, consent=payload.external_ai_consent,
    )
    return success(ProductAnswer(answer=text))
